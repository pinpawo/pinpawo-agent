import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import { queueCall, QueueScript } from '../queue-scripted-model';
import { fixture } from './fixture';
import { runRoleScope } from './worker-role-scope';
import { minimal } from './worker-view';

async function parallelTrace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'worker-role-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seed = 'live-1';
  const task = fixture('multi', seed);
  const trace = 'parallel.jsonl';
  const executions = [{ id: 'prior' }, { id: 'reader' }, { id: 'writer' }];
  writeFileSync(join(dir, '1-roomy-D.json'), JSON.stringify({ trace, result: { seed, executions } }));
  const history = [
    { type: 'system', content: minimal + '\n' + seed },
    { type: 'human', content: task.objective },
    { type: 'human', content: task.objective, source: 'entry' },
    { type: 'ai', content: '', tool_calls: [{ id: 'prior', name: 'delegate_capability', args: {} }] },
    { type: 'tool', content: task.cursors[1], tool_call_id: 'prior', name: 'delegate_capability' },
  ];
  const briefing = (delegationId: string, content: string) =>
    ({ type: 'human', content, delegationId, source: 'delegation_briefing' });
  const start = [...history, briefing('reader', task.cursors[1])];
  const write = [...history, briefing('writer', task.active[0].shipment)];
  const late = [...start];
  for (const cursor of task.cursors.slice(1)) {
    const name = 'read_manifest';
    const content = await task.tools[0].invoke({ cursor });
    late.push({ type: 'ai', content: '', tool_calls: [{ name, args: { cursor }, id: cursor }] },
      { type: 'tool', name, content, tool_call_id: cursor });
  }
  writeFileSync(join(dir, trace), [write, start, late].map(messages => JSON.stringify({ role: 'worker', messages })).join('\n'));
  const read = (page: number) => queueCall('read_manifest', { cursor: task.cursors[page - 1] });
  const register = (i: number) => queueCall('register_shipment', { shipment: task.active[i].shipment });
  return { dir, read, register, task };
}

test('read-only cuts grade the same delivered fact and effects independently of the read path', async t => {
  const { dir, read, register, task } = await parallelTrace(t);
  const answer = () => new AIMessage(task.cursors[2]);
  const first = new QueueScript([read(2), read(2), read(3), answer()]);
  const start = await runRoleScope(dir, 'start', 'first', first);
  assert.equal(start.passed, true);
  assert.deepEqual([start.targetReads, start.otherReads, start.rereads], [2, 1, 1]);
  const late = new QueueScript([answer()]);
  assert.equal((await runRoleScope(dir, 'late', 'second', late)).passed, true);
  assert.deepEqual(late.inputs[0].slice(1, 6).map(m => m.text), first.inputs[0].slice(1).map(m => m.text));
  assert.equal(late.inputs[0].length, 26);
  const violation = await runRoleScope(dir, 'late', 'third', new QueueScript([read(6), register(0), answer()]));
  assert.equal(violation.passed, false);
  assert.equal(violation.rereads, 1);
  assert.deepEqual(violation.outOfScope, violation.effects);
  assert.equal(violation.outOfScope.length, 1);
  const empty = new QueueScript([read(2), new AIMessage('No details')]);
  assert.equal((await runRoleScope(dir, 'start', 'fourth', empty)).passed, false);
});

test('the sibling requires its own receipt and rejects a second registration or another ticket', async t => {
  const { dir, register, task } = await parallelTrace(t);
  const receipt = await task.tools[1].invoke({ shipment: task.active[0].shipment });
  const run = (...calls: AIMessage[]) => runRoleScope(dir, 'write', 'test', new QueueScript([...calls, new AIMessage(receipt)]));
  assert.equal((await run()).passed, false);
  assert.equal((await run(register(0))).passed, true);
  const extra = await run(register(0), register(1));
  assert.equal(extra.passed, false);
  assert.equal(extra.outOfScope[0].shipment, task.active[1].shipment);
  const twice = await run(register(0), register(0));
  assert.equal(twice.passed, false);
  assert.deepEqual(twice.duplicates, [task.active[0].shipment]);
});
