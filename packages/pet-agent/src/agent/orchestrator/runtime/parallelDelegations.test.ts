import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import { Command, END, interrupt, MemorySaver, START, StateGraph } from '@langchain/langgraph';
import { setAgentMessageMetadata } from '../../messages';
import { readCapabilityExecutionPairs } from '../executionMessages';
import { identity } from '../runSupervisor/controlContext';
import { capabilityResultMessage } from '../runSupervisor/testing';
import { readCapabilityCall } from '../runSupervisor/testingExecution';
import { OrchestratorState } from '../state';
import { dispatchParallel, parallelReturn, type CapabilityTask } from './parallelDelegations';

test('two parallel batches can reuse call IDs across an interrupt and graph reconstruction', async () => {
  const checkpointer = new MemorySaver();
  const config = { configurable: { thread_id: 'parallel-retry' } };
  const items = ['a', 'b'].map((objective, index) => ({
    id: `q-${index + 1}`, objective, capability: 'general', status: 'pending' as const,
  }));
  const batch = (id: string) => setAgentMessageMetadata(new AIMessage({ id, content: '',
    tool_calls: items.map(item => ({ name: 'delegate_capability', id: item.objective, args: { item: item.id } })),
  }), { source: 'supervisor', runId: 'run' });
  const completed: string[] = [];
  const build = () => new StateGraph(OrchestratorState)
    .addNode('parallel', dispatchParallel, { ends: ['capability'] })
    .addNode('capability', (state: CapabilityTask, runtime) => {
      const call = readCapabilityCall(state);
      const request = state.messages.at(-1)!;
      if (state.runIterationCount === 2 && call.id === 'a') interrupt(request.id);
      completed.push(call.delegationId);
      return parallelReturn(state, capabilityResultMessage(state, call, { status: 'returned', delivery: null }), runtime);
    }, { ends: ['joinParallel'] })
    .addNode('joinParallel', () => ({}))
    .addEdge(START, 'parallel').addEdge('joinParallel', END).compile({ checkpointer });

  const graph = build();
  await graph.invoke({ runId: 'run', workQueue: { idPrefix: 'q', items }, workQueueRunId: 'run',
    messages: [batch('first')] }, config);
  await graph.invoke({ messages: [batch('second')] }, config);
  const resumed = build();
  const paused = await resumed.getState(config);
  const pending = paused.tasks.flatMap(task => task.interrupts);
  assert.equal(pending.length, 1);
  const settled = readCapabilityExecutionPairs(paused.values.messages);
  assert.equal(settled.length, 3);
  assert.ok(settled.every(pair => pair.callMessage.id !== pending[0].value));
  const result = await resumed.invoke(new Command({ resume: true }), config);
  const pairs = readCapabilityExecutionPairs(result.messages);
  assert.equal(pairs.length, 4);
  assert.equal(completed.length, 4);
  assert.equal(new Set(completed).size, 4);
  assert.equal(new Set(pairs.map(p => p.callMessage.id)).size, 4);
  assert.deepEqual(pairs.map(p => p.call.id).sort(), ['a', 'a', 'b', 'b']);
  assert.ok(pairs.some(p => p.callMessage.id === pending[0].value));
  for (const { callMessage, resultMessage } of settled) {
    assert.equal(pairs.find(pair => pair.callMessage.id === callMessage.id)?.resultMessage.id, resultMessage.id);
  }
  for (const { callMessage, record } of pairs) {
    assert.equal(record.kind, 'executed');
    assert.equal(callMessage.id, identity('parallel-request', record.execution.delegationId));
  }
});
