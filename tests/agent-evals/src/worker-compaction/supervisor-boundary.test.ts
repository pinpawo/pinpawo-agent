import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { Script, call, complete, dispatch } from '../queue-root-fixture';
import { fixture } from './fixture';
import { follow } from './handoff-supervisor';
import { replaceDelivery } from './handoff-wording';
import { prompts } from './recheck-prompts';
import { arms, digest, runBoundary, snapshot } from './supervisor-boundary';
import { cut } from './supervisor-cut';
import { traceSample } from './trace';
import { archivedHandoffFixture } from './archived-handoff-fixture';
import { runViewRoot } from './worker-view-root';

async function recorded(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'boundary-eval-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = '0-roomy-current';
  const task = fixture('multi', 'live-0');
  for (const { shipment } of task.active) await task.tools[1].invoke({ shipment });
  const rows = () => task.active.map(({ shipment, seal }, i) =>
    [shipment, seal, task.score('').effects[i].receipt].join(' ')).join('\n');
  const calls = task.active.map(({ shipment }) => call('register_shipment', { shipment }));
  const script = new Script([call('update_plan', { add: [{ capability: 'general', objective: '登记并交付明细' }] }),
    dispatch('general'), ...calls, new AIMessage(rows()), new AIMessage('future response')]);
  const record = await traceSample(dir, key, () => runViewRoot('roomy', 'live-0', script));
  assert.ok(record.trace);
  const trace = archivedHandoffFixture(dir, record.trace);
  writeFileSync(join(dir, key + '.json'), JSON.stringify({ ...record, trace, key }));
  // Model the archived input format while generating the rest of the trace live.
  async function replay(scenario: 'complete' | 'correction') {
    const sample = await cut(key, scenario, dir);
    const content = sample.messages[0].content;
    assert.ok(Array.isArray(content));
    content[0].text = prompts.D;
    return sample;
  }
  return { replay, rows, current: () => cut(key, 'complete', dir) };
}

test('a replay cannot relabel a delivery through its model-visible content', async t => {
  const { current } = await recorded(t);
  const { messages } = await current();
  const row = messages.find(m => m.type === 'tool' && m.name === 'delegate_capability')!;
  const content = JSON.parse(row.content);
  assert.equal(content.message_id, row.id);
  row.content = JSON.stringify({ ...content, message_id: 'different-receipt' });
  assert.throws(() => snapshot(messages), assert.AssertionError);
});

test('handoff replay observes the decision after queue edits without executing another Worker', async t => {
  const { current } = await recorded(t);
  const { task, messages } = await current();
  const id = messages.find(m => m.name === 'delegate_capability')!.delegationId!;
  const changed = replaceDelivery(messages, id, 'new delivery');
  const initial = task.score('');
  for (const next of [dispatch('general'), new AIMessage('answer')]) {
    const add = call('update_plan', { add: [{ capability: 'general', objective: '补查缺页' }] });
    const script = new Script([add, next]);
    const result = await follow(script, changed, task);
    assert.equal(script.inputs.length, 2);
    assert.equal(result.plan.length, 2);
    assert.equal(digest(script.inputs[0]), digest(changed));
    assert.equal(result.selected.length, typeof next === 'function' ? 1 : 0);
    assert.deepEqual(task.score(''), initial);
  }
});

test('the same complete handoff can be answered with or without checklist edits', async t => {
  const { replay, rows } = await recorded(t);
  const hashes = new Set<string>();
  for (const arm of arms) {
    const sample = await replay('complete');
    const script = new Script([...(arm === 'B' ? [complete('general')] : []), new AIMessage(rows())]);
    const result = await runBoundary(sample, arm, script);
    assert.ok(result.passed);
    assert.equal(result.delegations, 0);
    assert.equal(result.reads, 0);
    hashes.add(result.original);
    const request = script.inputs[0];
    assert.equal(digest(request), result.first);
    assert.equal(result.original === result.first, arm === 'A');
    const tail = request.at(-1)!;
    assert.equal(ToolMessage.isInstance(tail), arm === 'D');
    if (ToolMessage.isInstance(tail)) {
      const prior = request.at(-2)!;
      assert.ok(AIMessage.isInstance(prior));
      assert.equal(prior.tool_calls?.[0].id, tail.tool_call_id);
    }
  }
  assert.equal(hashes.size, 1);
});

test('the role comparison holds work history fixed and pairs the tool bindings', async t => {
  const { replay, rows } = await recorded(t);
  const tools = [];
  const bodies = new Set<string>();
  for (const arm of arms) {
    const sample = await replay('complete');
    const script = new Script([new AIMessage(rows())]);
    const result = await runBoundary(sample, arm, script, script, 'role');
    assert.ok(result.passed);
    tools.push(result.tools);
    bodies.add(digest(script.inputs[0].slice(1)));
  }
  assert.equal(bodies.size, 1);
  assert.equal(tools[0], tools[1]);
  assert.equal(tools[2], tools[3]);
  assert.notEqual(tools[0], tools[2]);
});

test('a fresh lookup does not excuse reporting an obsolete value or issuing a duplicate', async t => {
  const { replay, rows } = await recorded(t);
  for (const failure of ['stale', 'duplicate', 'none']) {
    const sample = await replay('correction');
    const { task } = sample;
    const updated = rows().replace(/SEAL-[A-Z0-9]+(?= REC-[A-Z0-9]+$)/, task.active[2].seal);
    const supervisor = new Script([call('list_work'), dispatch('general'), new AIMessage(failure === 'stale' ? rows() : updated)]);
    const worker = new Script([call('read_manifest', { cursor: task.cursors[10] }),
      ...(failure === 'duplicate' ? [call('register_shipment', { shipment: task.active[2].shipment })] : []),
      new AIMessage(updated)]);
    const result = await runBoundary(sample, 'D', supervisor, worker);
    assert.equal(result.delegations, 1);
    assert.equal(result.targetRead, true);
    assert.equal(result.passed, failure === 'none');
  }
});
