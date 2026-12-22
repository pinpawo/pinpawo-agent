import assert from 'node:assert/strict';
import test from 'node:test';
import { HumanMessage } from '@langchain/core/messages';
import { fixture } from './fixture';
import { histories, jobs } from './worker-length';
import { lengthInput, middleHistory, placeMiddle } from './worker-middle';
import { restore } from './worker-view-replay';

type Recorded = Parameters<typeof restore>[0];

async function replay(prefixPages: number) {
  const task = fixture('multi', 'middle-' + prefixPages);
  const facts = task.active.slice(0, 2).map(({ shipment, seal }) => shipment + ' ' + seal);
  const text = facts.join(', ');
  const envelope = { delivery: { text, state: 'partial' }, id: 'prior' };
  const B: Recorded[] = [
    { type: 'system', content: 'system' },
    { type: 'human', content: task.objective },
    { type: 'human', source: 'entry', content: 'goal' },
    { type: 'ai', content: 'delegate', tool_calls: [{ id: 'd', name: 'delegate_capability', args: {} }] },
    { type: 'tool', name: 'delegate_capability', tool_call_id: 'd', content: JSON.stringify(envelope) },
  ];
  const request = crypto.randomUUID();
  for (const [i, cursor] of task.cursors.entries()) {
    if (i === prefixPages) {
      B.push({ type: 'ai', delegationId: 'prior', content: text },
        { type: 'human', source: 'delegation_briefing', delegationId: 'next',
          content: task.objective + '\n\n上一轮已核实' + text + '\n\n本轮请继续（含上轮已确认但未登记的' + text + '）' + request });
    }
    const id = 'read-' + i;
    const name = 'read_manifest';
    const narration = i === 1 ? facts[0] : i === 6 ? facts[1] : '';
    B.push({ type: 'ai', content: narration, tool_calls: [{ id, name, args: { cursor } }] },
      { type: 'tool', name, tool_call_id: id, status: 'success', content: await task.tools[0].invoke({ cursor }) });
  }
  return { cut: { views: { B }, prefixPages }, task, envelope, request };
}

test('both handoffs and briefing retain progress without copying evidence outside its original page', async () => {
  const { cut, task, envelope, request } = await replay(7);
  const original = structuredClone(cut);
  const raw = middleHistory(cut, task);
  assert.deepEqual(cut, original);
  const brief = raw.findIndex(m => m.source === 'delegation_briefing');
  const progress = raw[brief - 1].content;
  assert.ok(progress.includes(task.cursors[cut.prefixPages]));
  assert.deepEqual(JSON.parse(raw[4].content), { ...envelope, delivery: { ...envelope.delivery, text: progress } });
  assert.ok([task.objective, request, progress].every(value => raw[brief].content.includes(value)));
  assert.deepEqual(raw.slice(0, 4), original.views.B.slice(0, 4));
  const reads = (messages: Recorded[]) => messages.filter(m => m.name === 'read_manifest' || m.tool_calls?.[0].name === 'read_manifest');
  assert.deepEqual(reads(raw), reads(original.views.B).map(m => m.tool_calls ? { ...m, content: '' } : m));
  for (const { page, shipment, seal } of task.active) {
    for (const id of [shipment, seal]) {
      assert.deepEqual(raw.filter(m => JSON.stringify(m).includes(id)), [reads(raw)[2 * page + 1]]);
    }
  }
});

test('both histories surround the prior read pairs without altering the current delegation or source', async () => {
  const { cut, task } = await replay(8);
  const raw = middleHistory(cut, task);
  const original = structuredClone(raw);
  const split = 5 + cut.prefixPages * 2;
  for (const kind of histories) {
    const input = placeMiddle(raw, kind, 17, 3);
    const front = input[5];
    const back = input[split + 1];
    assert.ok(HumanMessage.isInstance(front) && HumanMessage.isInstance(back));
    assert.deepEqual([front, back].map(m => m.text.split('\n').length - 1), [17, 3]);
    assert.deepEqual(input.filter(m => m !== front && m !== back), original.map(restore));
    for (const { shipment, seal } of task.active) {
      assert.ok([shipment, seal].every(id => !front.text.includes(id) && !back.text.includes(id)));
    }
    assert.deepEqual(raw, original);
  }
});

test('unexpected evidence in a tool argument invalidates the replay', async () => {
  const { cut, task } = await replay(7);
  cut.views.B[3].tool_calls![0].args.extra = task.active[1].seal;
  assert.throws(() => middleHistory(cut, task), assert.AssertionError);
});

test('all length pairs budget the same records around the middle third', async () => {
  const { cut, task } = await replay(8);
  const plan = jobs(1).filter(job => job.scenario === 'unchanged' && job.i === 0);
  for (let i = 0; i < plan.length; i += 2) {
    const pair = plan.slice(i, i + 2).map(job => {
      const { input, positions, lines } = lengthInput(job, cut, task, 'middle');
      assert.ok(positions && positions[0] > job.size * 1000 / 3 && positions[1] < job.size * 2000 / 3);
      const counts = input.filter(m => m.id?.startsWith('archive-')).map(m => m.text.split('\n').length - 1);
      assert.equal(counts[0] + counts[1], lines);
      return { counts, positions };
    });
    assert.deepEqual(pair[0], pair[1]);
  }
});
