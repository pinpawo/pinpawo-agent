import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { parallelObserver } from './parallel-observer';
import { call, dispatch, fixture, Issuer, Script, type Effect } from './queue-root-fixture';

test('model intervals and visible execution IDs match actual Root and Worker calls', async () => {
  const { callback, calls } = parallelObserver();
  const ledger: Effect[] = [];
  const registry = fixture('observe', ledger);
  const add = ['north', 'east'].map(capability => ({ capability, objective: 'Issue ' + capability }));
  const act = new Script([
    call('update_plan', { add }), dispatch('north'), dispatch('east'),
    new AIMessage({ content: 'Done', usage_metadata: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } }),
  ]);
  const answer = new Script([call('plan_request', { goal: 'Issue north and east' })]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: { act, answer, subagent: new Issuer() } });
  const input = buildOrchestratorRunInput([new HumanMessage('Issue north and east')]);
  await graph.invoke(input, { configurable: { thread_id: randomUUID(), registry }, callbacks: [callback] });
  const supervisor = calls.filter(c => c.role === 'supervisor');
  assert.deepEqual(supervisor.flatMap(c => c.tools.map(t => t.name)),
    ['update_plan', 'delegate_capability', 'delegate_capability']);
  assert.equal(supervisor.at(-1)?.tokens, 7);
  assert.deepEqual(supervisor.at(-1)?.publicIds, ledger.map(e => e.delegationId));
  const workers = calls.filter(c => c.role === 'worker');
  assert.equal(workers.length, 4);
  for (const [index, effect] of ledger.entries()) {
    const pair = workers.filter(c => c.delegationId === effect.delegationId);
    assert.deepEqual(pair.map(c => c.desk), [effect.desk, effect.desk]);
    assert.deepEqual(pair.map(c => c.privateIds), [[], [effect.delegationId]]);
    assert.ok(pair.every(c => c.publicIds.length === index));
    assert.ok(pair[0].end <= pair[1].start);
  }
  assert.ok(calls.every(c => c.runId === input.runId && c.status === 'completed' && c.start < c.end));
  assert.equal(new Set(calls.map(c => c.modelRunId)).size, calls.length);
});

test('visible codes include a separate line in an encoded receipt and exclude longer identifiers', async () => {
  const { callback, calls } = parallelObserver();
  const message = new ToolMessage({ name: 'delegate_capability', tool_call_id: 'return',
    content: JSON.stringify({ delivery: { text: 'Issued\nWH-AB012345\nWH-AB0123456 WH-AB012345-X xWH-AB012346 WH-AB012347z' } }) });
  await new Script([new AIMessage('ok')]).invoke([message], {
    metadata: { frameworkComponent: 'run_supervisor' }, callbacks: [callback],
  });
  assert.deepEqual(calls[0].visibleCodes, ['WH-AB012345']);
});

test('a concurrent model error closes only that request', async () => {
  const { callback, calls } = parallelObserver();
  const model = new Script([new AIMessage('ok'), () => { throw new Error('script failure'); }]);
  await Promise.allSettled(['a', 'b'].map(runId => model.invoke([new HumanMessage(runId)], {
    metadata: { frameworkComponent: 'run_supervisor', runId }, callbacks: [callback],
  })));
  assert.deepEqual(calls.map(c => [c.runId, c.status]), [['a', 'completed'], ['b', 'error']]);
  assert.ok(calls.every(c => c.start < c.end));
});

test('production dispatches a model batch and exposes sibling results only after joining', async () => {
  const { callback, calls } = parallelObserver();
  const ledger: Effect[] = [];
  const add = ['north', 'east'].map(capability => ({ capability, objective: 'Issue ' + capability }));
  const act = new Script([
    call('update_plan', { add }),
    ids => new AIMessage({ content: '', tool_calls: add.flatMap(t => dispatch(t.capability)(ids).tool_calls!) }),
    new AIMessage('Done'),
  ]);
  const answer = new Script([call('plan_request', { goal: 'Issue north and east' })]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: { act, answer, subagent: new Issuer() } });
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage('Issue north and east')]), {
    configurable: { thread_id: randomUUID(), registry: fixture('scope', ledger) }, callbacks: [callback],
  });
  const supervisor = calls.filter(c => c.role === 'supervisor');
  assert.deepEqual(supervisor.map(c => c.tools.length), [1, 2, 0]);
  assert.deepEqual(new Set(supervisor.at(-1)?.publicIds), new Set(ledger.map(e => e.delegationId)));
  const workers = calls.filter(c => c.role === 'worker');
  assert.equal(workers.length, 4);
  for (const c of workers) {
    assert.equal(c.publicIds.length, 0);
    assert.ok(c.privateIds.every(id => id === c.delegationId));
    assert.ok(ledger.some(e => e.delegationId === c.delegationId && e.desk === c.desk));
  }
});
