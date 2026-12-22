import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { fixture } from './fixture';
import { histories, jobs, linesFor, sizes, withHistory } from './worker-length';
import { restore } from './worker-view-replay';

test('each size has paired histories, identical workloads and unique sample keys', () => {
  const plan = jobs(1);
  assert.equal(new Set(plan.map(j => j.key)).size, 144);
  for (const size of sizes) {
    for (const kind of histories) {
      const samples = plan.filter(j => j.kind === kind && j.size === size);
      assert.equal(samples.length, 12);
      assert.equal(samples.filter(j => j.scenario === 'unchanged').length, 6);
      assert.equal(samples.filter(j => j.scenario === 'correction').length, 3);
      assert.equal(samples.filter(j => j.scenario === 'gap').length, 3);
    }
  }
  assert.equal(new Set(jobs(2).map(j => j.key)).size, 288);
  for (let i = 0; i < plan.length; i += 2) {
    const { key, kind, ...left } = plan[i];
    const { key: otherKey, kind: otherKind, ...right } = plan[i + 1];
    assert.notEqual(kind, otherKind);
    assert.notEqual(key, otherKey);
    assert.deepEqual(left, right);
  }
});

test('logs grow at fixed boundaries without changing evidence, disclosing answers or splitting tool pairs', async () => {
  const seed = 'live-2';
  const task = fixture('multi', seed);
  const raw: Parameters<typeof restore>[0][] = [];
  for (const cursor of task.cursors) {
    const id = 'call-' + cursor;
    const name = 'read_manifest';
    const content = await task.tools[0].invoke({ cursor });
    raw.push({ type: 'ai', content: '', tool_calls: [{ id, name, args: { cursor } }] },
      { type: 'tool', name, tool_call_id: id, content });
  }
  const values = task.active.flatMap(row => [row.seal, row.shipment])
    .concat(task.reviseEvidence('gap').required, task.reviseEvidence('correction').required);
  const before = structuredClone(raw);
  const archives = histories.map(kind => {
    const small = withHistory(raw, kind, linesFor(seed, 16));
    const large = withHistory(raw, kind, linesFor(seed, 32));
    const logs = large.filter(m => m.type === 'human');
    assert.deepEqual(large.filter(m => m.type !== 'human'), raw.map(restore));
    assert.equal(logs.length, 3);
    for (const log of logs) {
      const i = large.indexOf(log);
      assert.ok(ToolMessage.isInstance(large[i - 1]));
      assert.ok(log.text.startsWith(small[i].text) && small[i].text.length < log.text.length);
      assert.ok(values.every(id => !log.text.includes(id)));
    }
    for (const [index, msg] of large.entries()) {
      if (AIMessage.isInstance(msg)) assert.ok(ToolMessage.isInstance(large[index + 1]));
    }
    return logs;
  });
  assert.deepEqual(raw, before);
  assert.notEqual(archives[0][0].text, archives[1][0].text);
  const [left, right] = archives.map(logs => logs.map(m => [m.id, m.text.split('\n').length]));
  assert.deepEqual(left, right);
});
