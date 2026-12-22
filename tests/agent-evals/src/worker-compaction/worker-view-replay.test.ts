import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { getAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages/metadata';
import { fixture } from './fixture';
import { loadReplay } from './worker-view-replay';

test('raw page coverage changes only the three paired read slots, never the ledger or outcome', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-view-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seed = 'live-2';
  const task = fixture('multi', seed);
  const delegationId = 'decision';
  const trace = 'fixture.jsonl';
  const result = { seed, executions: [{}, {}, {}, {}, { id: delegationId }] };
  writeFileSync(join(dir, seed + '.json'), JSON.stringify({ trace, result }));
  const events = [];
  const reads = [];
  for (const cursor of task.cursors) {
    const content = await task.tools[0].invoke({ cursor });
    events.push({ event: 'tool.start', name: 'read_manifest', id: cursor, input: JSON.stringify({ cursor }) },
      { event: 'tool.end', id: cursor, output: { content } });
    reads.push({ name: 'read_manifest', args: { cursor }, content });
  }
  const writes = [];
  for (const { shipment } of task.active) {
    writes.push({ name: 'register_shipment', args: { shipment }, content: await task.tools[1].invoke({ shipment }) });
  }
  const calls = [...reads.slice(-3), reads[0], reads[5], ...writes];
  const messages = [
    { type: 'system', content: 'system' },
    { type: 'human', source: 'worker_summary', id: 'saved', content: 'prior evidence' },
    { type: 'ai', content: '', tool_calls: calls.map(({ name, args }, i) => ({ id: 'id-' + i, name, args })) },
    ...calls.map(({ name, content }, i) => ({ type: 'tool', name, content, status: 'success', tool_call_id: 'id-' + i })),
    { type: 'human', source: 'delegation_briefing', delegationId, content: 'brief' },
  ];
  events.push({ event: 'model.start', role: 'worker', messages },
    { event: 'model.end', responses: [{ content: 'future answer' }] });
  writeFileSync(join(dir, trace), events.map(e => JSON.stringify(e)).join('\n'));
  const original = await loadReplay(dir, seed, 'original');
  assert.deepEqual(original.pages, [9, 10, 11, 1, 6]);
  assert.deepEqual(original.messages.map(m => m.text), messages.map(m => m.content));
  for (const coverage of ['prefix', 'relevant'] as const) {
    const replay = await loadReplay(dir, seed, coverage);
    assert.deepEqual(replay.pages, coverage === 'prefix' ? [9, 10, 1, 2, 3] : [9, 10, 1, 6, 11]);
    assert.deepEqual(replay.task.score('').effects, task.score('').effects);
    assert.deepEqual(replay.task.score('').visits, []);
    assert.equal(getAgentMessageMetadata(replay.messages.at(-1)!).delegationId, delegationId);
    const exchange = replay.messages[2];
    assert.ok(AIMessage.isInstance(exchange));
    for (const [i, page] of replay.pages.entries()) {
      const receipt = replay.messages[3 + i];
      assert.ok(ToolMessage.isInstance(receipt));
      assert.equal(receipt.tool_call_id, exchange.tool_calls![i].id);
      assert.equal(receipt.status, 'success');
      assert.equal(receipt.text, reads[page - 1].content);
      assert.deepEqual(exchange.tool_calls![i].args, reads[page - 1].args);
    }
  }
});
