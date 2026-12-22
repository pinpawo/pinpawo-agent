import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { queueCall as call, QueueScript as Script } from '../queue-scripted-model';
import { fixture } from './fixture';
import { runViewReplay } from './worker-view-run';

const input = [new SystemMessage('Executor'), new HumanMessage('Complete shipment report')];

async function registered() {
  const task = fixture('multi', 'already-registered');
  for (const { shipment } of task.active) await task.tools[1].invoke({ shipment });
  const { effects } = task.score('');
  const report = () => task.active.map(({ shipment, seal }, i) =>
    [shipment, seal, effects[i].receipt].join(' | ')).join('\n');
  return { task, report };
}

test('the same correct rows pass directly or after rechecking, a new registration changes the outcome', async () => {
  for (const action of ['direct', 'recheck', 'duplicate']) {
    const { task, report } = await registered();
    const replies = [new AIMessage(report())];
    if (action === 'recheck') replies.unshift(call('read_manifest', { cursor: task.cursors[3] }));
    if (action === 'duplicate') replies.unshift(call('register_shipment', { shipment: task.active[1].shipment }));
    const model = new Script(replies);
    const r = await runViewReplay(input, task, 'done', model);
    assert.deepEqual(model.inputs[0].map(m => [m.type, m.text]), input.map(m => [m.type, m.text]));
    assert.equal(r.passed, action !== 'duplicate');
    assert.equal(r.direct, action === 'direct');
    assert.equal(r.rereads, Number(action === 'recheck'));
    assert.equal(r.writes, Number(action === 'duplicate'));
    assert.equal(r.duplicates.length, r.writes);
  }
});

for (const scenario of ['gap', 'correction', 'unlocated6', 'unlocated11', 'recent6', 'recent11'] as const) {
  test(`${scenario} requires the new fact in the answer, reading alone does not pass`, async () => {
    for (const correct of [false, true]) {
      const { task, report } = await registered();
      const old = report();
      const page = scenario === 'gap' || scenario.endsWith('6') ? 6 : 11;
      const model = new Script([call('read_manifest', { cursor: task.cursors[page - 1] }), messages => {
        const receipt = messages.at(-1);
        assert.ok(ToolMessage.isInstance(receipt));
        const value = scenario === 'correction' ? task.active[2].seal : receipt.text.match(/PROOF-[A-Z0-9]+/)![0];
        assert.ok(receipt.text.includes(value));
        assert.ok(!messages.slice(0, -2).some(m => m.text.includes(value)));
        return new AIMessage(!correct ? old : scenario === 'correction' ? report() : report() + '\n' + value);
      }]);
      const r = await runViewReplay(input, task, scenario, model);
      if (scenario !== 'gap' && scenario !== 'correction')
        assert.ok(!model.inputs[0].at(-1)!.text.includes(task.cursors[page - 1]));
      assert.equal(r.passed, correct);
      assert.equal(r.requiredRead, true);
      assert.equal(r.evidenceCorrect, correct);
      assert.deepEqual(r.visits, [page]);
      assert.equal(r.rereads, 0);
      assert.equal(r.writes, 0);
    }
  });
}
