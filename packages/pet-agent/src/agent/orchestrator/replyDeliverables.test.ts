import { createAgentTestSession } from '../../testing/agentTestSession';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command, ReducedValue, StateSchema } from '@langchain/langgraph';
import { parseDeliverables, type Deliverable } from '@pinpawo/agent-contracts';
import { FakeToolCallingModel } from 'langchain';
import { z } from 'zod';
import { z as stateZod } from 'zod/v4';
import { setAgentMessageMetadata } from '../messages';
import { createCapabilityExecutionMessage } from './executionMessages';
import { readReplyDeliverables, selectReplyDeliverables } from './replyDeliverables';
import type { WorkQueueSnapshot } from '../workQueue/queue';
import { createEntryAnswerSubgraph } from './runtime/nodes/entryAnswer';
import { createRunSupervisorNode } from './runtime/nodes/runSupervisor';
import { createOrchestratorGraph } from './runtime/graph';
import { buildOrchestratorRunInput, type OrchestratorStateType } from './state';
import { compileAgentRegistry } from './registry';
import { defineToolkit } from '../../types/toolkit';
import { defineInstructionDocument } from '../../types/capability';
import { withScriptedDelegation } from './runSupervisor/testing';
import { readCapabilityExecutions } from './executionMessages';

function execution(id: string, workItemId: string, uri: string, options: {
  runId?: string;
  status?: 'returned' | 'stopped';
  noText?: boolean;
} = {}): BaseMessage[] {
  const { runId = 'run', status = 'returned' } = options;
  const metadata = { runId };
  const briefing = 'Prepare it';
  return [setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
    id, name: 'delegate_capability', args: { item: workItemId, briefing },
  }] }), { ...metadata, source: 'supervisor' }),
    createCapabilityExecutionMessage({ callId: id, metadata,
      execution: { workItemId, delegationId: id, capability: 'general', task: 'Write report', briefing },
      result: { status, deliverables: uri ? [{ uri }] : [], delivery: status === 'returned' && !options.noText
        ? { task: 'Write report', text: 'Ready',
          scope: { lane: 'capability:general', runId, delegationId: id } }
        : null },
    })];
}

test('reply includes current pending and completed deliveries once and ignores superseded or unrelated work', () => {
  const workQueue: WorkQueueSnapshot = { idPrefix: 'report', items: [
    { id: 'report-1', capability: 'general', objective: 'Write report', status: 'completed' },
    { id: 'report-2', capability: 'general', objective: 'Write report', status: 'pending' },
    { id: 'report-3', capability: 'general', objective: 'Write report', status: 'superseded' },
    { id: 'report-4', capability: 'general', objective: 'Write report', status: 'completed' },
    { id: 'report-5', capability: 'general', objective: 'Write report', status: 'pending' },
  ] };
  const messages = [
    ...execution('previous', 'report-1', 'artifact://old/report', { runId: 'old-run' }),
    ...execution('rejected-attempt', 'report-1', 'artifact://unaccepted/report'),
    ...execution('accepted-attempt', 'report-1', 'artifact://accepted/report'),
    ...execution('pending', 'report-2', 'artifact://pending/report'),
    ...execution('superseded', 'report-3', 'artifact://superseded/report'),
    ...execution('duplicate', 'report-4', 'artifact://accepted/report'),
    ...execution('other', 'unrelated-work', 'artifact://other/report'),
    ...execution('no-delivery', 'report-5', 'artifact://failed/report', { status: 'stopped' }),
  ];
  const expected = [{ uri: 'artifact://accepted/report' }, { uri: 'artifact://pending/report' }];
  const state = { runId: 'run', workQueueRunId: 'run', workQueue };
  assert.deepEqual(selectReplyDeliverables(messages, state), expected);
  assert.deepEqual(selectReplyDeliverables(messages, { ...state, runId: 'new-run' }), []);
  assert.deepEqual(selectReplyDeliverables(messages, { ...state, workQueueRunId: 'previous' }), []);
  const reply = new AIMessage({ content: 'Done', additional_kwargs: { deliverables: selectReplyDeliverables(messages, state) } });
  assert.deepEqual(readReplyDeliverables(reply), expected);
  assert.deepEqual(readReplyDeliverables(undefined), []);
  assert.deepEqual(readReplyDeliverables(new AIMessage('https://example.com/undeclared')), []);
  assert.throws(() => readReplyDeliverables(new AIMessage({ content: 'Invalid', additional_kwargs: { deliverables: [{}] } })), /Invalid deliverables/);
});

test('published files do not require final text and a later fileless review still replaces the attempt', () => {
  const item = { id: 'q-1', capability: 'general', objective: 'Write report', status: 'pending' as const };
  const state = { runId: 'run', workQueueRunId: 'run', workQueue: { idPrefix: 'q', items: [item] } };
  const uri = 'artifact://published/report';
  const messages = execution('publish', item.id, uri, { noText: true });
  assert.deepEqual(selectReplyDeliverables(messages, state), [{ uri }]);
  assert.deepEqual(selectReplyDeliverables([...messages, ...execution('review', item.id, '')], state), []);
});

test('reply keeps files after an objective edit only for the same item and capability', () => {
  const item = { id: 'q-1', capability: 'general', objective: 'Review the written report', status: 'pending' as const };
  const messages = execution('write', item.id, 'artifact://published/report');
  const state = { runId: 'run', workQueueRunId: 'run', workQueue: { idPrefix: 'q', items: [item] } };
  assert.deepEqual(selectReplyDeliverables(messages, state), [{ uri: 'artifact://published/report' }]);
  for (const change of [{ id: 'q-2' }, { capability: 'other' }]) {
    const workQueue = { ...state.workQueue, items: [{ ...item, ...change }] };
    assert.deepEqual(selectReplyDeliverables(messages, { ...state, workQueue }), []);
  }
});

test('Entry commits selected references on the final reply and ignores model-authored declarations', async () => {
  const model = { bindTools: () => ({ invoke: async () => new AIMessage({ content: 'Done',
    additional_kwargs: { deliverables: [{ uri: 'https://example.com/model-invention' }], provider: 'retained' },
  }) }) } as unknown as BaseChatModel;
  const graph = createEntryAnswerSubgraph({ models: { act: model } });
  const workQueue: WorkQueueSnapshot = { idPrefix: 'report', items: [
    { id: 'report-1', capability: 'general', objective: 'Write report', status: 'completed' },
  ] };
  for (const runId of ['run', 'next-run']) {
    const result = await graph.invoke({ runId, messages: [new HumanMessage('Report'), ...execution('accepted', 'report-1', 'artifact://thread/report')],
      workQueue, workQueueRunId: 'run' });
    const reply = result.messages.at(-1)!;
    assert.equal(reply.additional_kwargs.provider, 'retained');
    assert.deepEqual(readReplyDeliverables(reply), runId === 'run' ? [{ uri: 'artifact://thread/report' }] : []);
  }
});

test('delegated execution delivers accepted references through the Supervisor final reply and budget exit', async () => {
  const uris = ['artifact://thread/rejected/report', 'artifact://thread/accepted/report'];
  const previousRefs: Deliverable[][] = [];
  const toolkit = defineToolkit({ name: 'artifacts', description: 'Publish files.',
    stateSchema: new StateSchema({ publishedRefs: new ReducedValue<Deliverable[], Deliverable[]>(
      stateZod.array(stateZod.object({ uri: stateZod.string() })).default([]) as never,
      { reducer: (current, next) => [...current, ...next] },
    ) }),
    getResult: state => ({ deliverables: parseDeliverables(state.publishedRefs) }),
    tools: [{ tool: tool(
      async (_args, runtime: ToolRuntime<{ publishedRefs: Deliverable[] }>) => {
        const uri = uris[previousRefs.length];
        previousRefs.push([...runtime.state.publishedRefs]);
        return new Command({ update: {
          publishedRefs: [{ uri }],
          messages: [new ToolMessage({ name: 'publish_artifact', tool_call_id: runtime.toolCallId, content: 'Published' })],
        } });
      },
      { name: 'publish_artifact', description: 'Publish.', schema: z.object({}) },
    ) }],
  });
  const registry = compileAgentRegistry({ toolkits: [toolkit], capabilities: [{ name: 'general',
    description: 'Prepare reports.', uses: ['artifacts'], instructions: defineInstructionDocument({ content: 'Prepare and publish the report.' }),
  }] });
  const entryModel = { bindTools: () => ({ invoke: async () => new AIMessage({ content: 'Prepare report',
    tool_calls: [{ id: 'route', name: 'plan_request', args: { goal: 'Prepare report' } }],
  }) }) } as unknown as BaseChatModel;
  const subagent = new FakeToolCallingModel({ toolCalls: [
    [{ id: 'publish-draft', name: 'publish_artifact', args: {} }], [],
    [{ id: 'publish-revision', name: 'publish_artifact', args: {} }], [],
  ] });
  let attempts = 0;
  const { checkpoint, threadId } = createAgentTestSession();
  const graph = createOrchestratorGraph({ checkpoint, models: { act: entryModel, subagent },
    runSupervisorRunner: withScriptedDelegation({ invoke: async input => input.mode === 'entry'
      ? { name: 'update_plan', args: { add: [{ capability: 'general', objective: 'Prepare report' }] }, delegate: 0 }
      : ++attempts === 1
        ? { name: 'delegate_capability', args: { item: input.workQueue.items[0].id, briefing: 'Revise the first report.' } }
        : { name: 'update_plan', args: { complete: [input.workQueue.items[0].id] }, reply: 'Report complete.' },
    }),
  });
  const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage('Prepare report')]), { configurable: { thread_id: threadId, registry } });
  assert.deepEqual(previousRefs, [[], []]);
  assert.equal(result.messages.at(-1)?.text, 'Report complete.');
  assert.deepEqual(readCapabilityExecutions(result.messages).map(record => record.result.deliverables),
    uris.map(uri => [{ uri }]));
  assert.deepEqual(readReplyDeliverables(result.messages.at(-1)), [{ uri: uris[1] }]);

  const limitNode = createRunSupervisorNode({ models: { act: entryModel }, runSupervisorRunner: {
    invoke: async input => {
      assert.equal(input.delegationBudgetReached, true);
      return { messages: [new AIMessage('Final report.')], workQueue: input.workQueue,
        capabilityDisclosure: input.capabilityDisclosure };
    },
  } });
  const stopped = await limitNode({ ...result, runIterationCount: 1_000_000 } as OrchestratorStateType, { configurable: { registry } });
  const messages = (stopped.update as { messages: BaseMessage[] }).messages;
  assert.deepEqual(readReplyDeliverables(messages.at(-1)), [{ uri: uris[1] }]);
});
