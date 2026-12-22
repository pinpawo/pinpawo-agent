import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import { SUBAGENT_GOVERNING_PROMPT } from '../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt';
import { crossingViews, measure } from './worker-crossing';
import type { restore } from './worker-view-replay';

type Recorded = Parameters<typeof restore>[0];
const cursors = ['first', 'second', 'third', 'fourth'];
const read = (cursor: string) => ({ name: 'read_manifest', args: { cursor } });
const write = (shipment: string) => ({ name: 'register_shipment', args: { shipment } });

test('the same evidence crosses the handoff, then only the earlier private history is compressed', () => {
  const suffix = '\n\n' + crypto.randomUUID();
  const base = [
    { type: 'system', content: SUBAGENT_GOVERNING_PROMPT + suffix },
    { type: 'human', content: 'request' },
    { type: 'human', source: 'entry', content: 'goal' },
  ];
  const brief = (id: string) => ({ type: 'human', source: 'delegation_briefing', delegationId: id, content: id });
  const exchange = (id: string, name: string, args = {}): Recorded[] => [
    { type: 'ai', content: '', tool_calls: [{ id, name, args }] },
    { type: 'tool', name, content: id, tool_call_id: id, status: 'success' },
  ];
  const earlier = exchange('r1', 'read_manifest', { cursor: cursors[0] });
  const later = exchange('r2', 'read_manifest', { cursor: cursors[1] });
  const delivery = { type: 'ai', name: 'model', content: 'done', delegationId: 'first' };
  const handoff = exchange('done', 'delegate_capability');
  const summary = { type: 'human', source: 'worker_summary', content: 'summary' };
  const first = [...base, brief('first'), ...earlier, ...exchange('budget', 'runtime_budget_status')];
  const second = [...base, ...handoff, summary, brief('second'), ...later];
  const before = structuredClone({ first, delivery, second });
  const { A, B, C, D } = crossingViews(first, delivery, second);
  assert.deepEqual({ first, delivery, second }, before);
  assert.deepEqual(A, [...base, brief('first'), ...earlier, ...later]);
  assert.deepEqual(B, [...base, ...handoff, ...earlier, delivery, brief('second'), ...later]);
  assert.deepEqual(C, second);
  assert.notEqual(D[0].content, C[0].content);
  assert.ok(D[0].content.endsWith(suffix));
  assert.deepEqual(D.slice(1), C.slice(1));
});

const change = { page: 2, required: ['new-shipment', 'new-seal'], superseded: 'withdrawn' };

test('mixed requests preserve repeats and separate changed evidence from older and recent reads', () => {
  const calls = [read('fourth'), write('active'), read('second'), read('first'), write('withdrawn'), read('fourth')];
  const batch = new AIMessage({ content: '', tool_calls: calls });
  const baseline = measure(batch, cursors, 2);
  assert.deepEqual(baseline.old, [2, 1]);
  assert.ok(!baseline.target && !baseline.stale);
  const result = measure(batch, cursors, 2, change);
  assert.deepEqual(result.reads, [4, 2, 1, 4]);
  assert.deepEqual(result.old, [1]);
  assert.deepEqual(result.recent, [4, 4]);
  assert.equal(result.writes, 2);
  assert.ok(result.target && result.stale && !result.fresh);
  const later = measure(batch, cursors, 2, { ...change, page: 4 });
  assert.ok(later.target && later.recent.length === 0);
});

test('only complete new facts count as fresh, independent of tool selection', () => {
  const answer = new AIMessage({ content: change.required[1],
    tool_calls: [read('unknown'), { name: 'other', args: { cursor: 'second' } }, write('active')] });
  const partial = measure(answer, cursors, 2, change);
  assert.deepEqual(partial.reads, []);
  assert.ok(!partial.target && !partial.stale && !partial.fresh);
  const reply = measure(new AIMessage([...change.required].reverse().join(' ')), cursors, 2, change);
  assert.ok(reply.fresh && !reply.target);
});
