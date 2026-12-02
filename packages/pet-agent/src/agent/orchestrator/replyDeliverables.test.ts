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
import { readReplyDeliverables, readReplyResultReferences, withPlannedReplyOutput, withPlannedReviewStopOutput } from './replyDeliverables';
import type { RunSupervisorState } from './runSupervisor/state';
import { createEntryAnswerSubgraph } from './runtime/nodes/entryAnswer';
import { createRunSupervisorNode } from './runtime/nodes/runSupervisor';
import { createOrchestratorGraph } from './runtime/graph';
import { buildOrchestratorRunInput, type OrchestratorStateType } from './state';
import { compileAgentRegistry } from './registry';
import { defineToolkit } from '../../types/toolkit';
import { defineInstructionDocument } from '../../types/capability';
import { withScriptedDelegation } from './runSupervisor/testing';
import { readCapabilityExecutions } from './executionMessages';

function execution(id: string, planItemId: string, uri: string, runId = 'run'): BaseMessage[] {
  const metadata = { runId, taskId: 'task' };
  return [setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{ id, name: 'delegate_capability', args: {} }] }), metadata),
    createCapabilityExecutionMessage({ callId: id, metadata,
      execution: { planItemId, delegationId: id, capability: 'general', task: 'Write report', briefing: 'Prepare it' },
      result: { status: 'returned', deliverables: [{ uri }], delivery: { id: `delivery:${id}`, task: 'Write report', text: 'Ready',
        scope: { lane: 'capability:general', runId, taskId: 'task', delegationId: id } } },
    })];
}

test('reply selects only latest accepted executions from its own run and deduplicates in publication order', () => {
  const plan: RunSupervisorState = { runId: 'run', goal: 'Reports', plan: [
    { id: 'a', capability: 'general', objective: 'A', status: 'completed' },
    { id: 'b', capability: 'general', objective: 'B', status: 'pending' },
    { id: 'c', capability: 'general', objective: 'C', status: 'superseded' },
    { id: 'd', capability: 'general', objective: 'D', status: 'completed' },
  ] };
  const messages = [
    ...execution('previous', 'a', 'artifact://old/report', 'old-run'),
    ...execution('rejected-attempt', 'a', 'artifact://unaccepted/report'),
    ...execution('accepted-attempt', 'a', 'artifact://accepted/report'),
    ...execution('pending', 'b', 'artifact://pending/report'),
    ...execution('superseded', 'c', 'artifact://superseded/report'),
    ...execution('duplicate', 'd', 'artifact://accepted/report'),
  ];
  const reply = withPlannedReplyOutput(new AIMessage('Done'), messages, plan, 'run');
  const otherRun = withPlannedReplyOutput(new AIMessage('Done'), messages, plan, 'new-run');
  assert.deepEqual(readReplyDeliverables(otherRun), []);
  assert.deepEqual(readReplyResultReferences(otherRun), []);
  assert.deepEqual(readReplyResultReferences(reply).map(reference => reference.id), [
    'delivery:rejected-attempt', 'delivery:accepted-attempt', 'delivery:pending', 'delivery:superseded', 'delivery:duplicate',
  ]);
  assert.deepEqual(readReplyDeliverables(reply), [{ uri: 'artifact://accepted/report' }]);
  assert.deepEqual(readReplyDeliverables(undefined), []);
  assert.deepEqual(readReplyDeliverables(new AIMessage('https://example.com/undeclared')), []);
  assert.throws(() => readReplyDeliverables(new AIMessage({ content: 'Invalid', additional_kwargs: { deliverables: [{}] } })), /Invalid deliverables/);
});

test('approval stop retains prior same-turn evidence without publishing attachments', () => {
  const history = [...execution('another-run', 'old', 'artifact://old/report', 'old'),
    ...execution('earlier-this-run', 'current', 'artifact://current/report')];
  const reply = withPlannedReviewStopOutput(new AIMessage('Review declined.'), history, 'run');
  assert.deepEqual(readReplyDeliverables(reply), []);
  assert.deepEqual(readReplyResultReferences(reply), [
    { id: 'delivery:earlier-this-run', title: 'Write report', text: 'Ready' },
  ]);
});

test('Entry commits selected references on the final reply and ignores model-authored declarations', async () => {
  const model = { bindTools: () => ({ invoke: async () => new AIMessage({ content: 'Done',
    additional_kwargs: { deliverables: [{ uri: 'https://example.com/model-invention' }],
      resultReferences: [{ id: 'invented', title: 'Invented', text: 'Not a runtime result' }], provider: 'retained' },
  }) }) } as unknown as BaseChatModel;
  const graph = createEntryAnswerSubgraph({ models: { act: model } });
  const plan: RunSupervisorState = { runId: 'run', goal: 'Report', plan: [
    { id: 'report', capability: 'general', objective: 'Report', status: 'completed' },
  ] };
  for (const runId of ['run', 'next-run']) {
    const result = await graph.invoke({ runId, messages: [new HumanMessage('Report'), ...execution('accepted', 'report', 'artifact://thread/report')],
      runSupervisorState: plan }, { configurable: { registry: compileAgentRegistry({ capabilities: [], toolkits: [] }) } });
    const reply = result.messages.at(-1)!;
    assert.equal(reply.additional_kwargs.provider, 'retained');
    assert.deepEqual(readReplyDeliverables(reply), runId === 'run' ? [{ uri: 'artifact://thread/report' }] : []);
    assert.deepEqual(readReplyResultReferences(reply), runId === 'run'
      ? [{ id: 'delivery:accepted', title: 'Write report', text: 'Ready' }] : []);
  }
});

test('delegated execution delivers accepted references through the Supervisor final reply and budget exit', async () => {
  const uris = ['artifact://thread/rejected/report', 'artifact://thread/accepted/report'];
  let published = 0;
  const toolkit = defineToolkit({ name: 'artifacts', description: 'Publish files.',
    stateSchema: new StateSchema({ publishedRefs: new ReducedValue<Deliverable[], Deliverable[]>(
      stateZod.array(stateZod.object({ uri: stateZod.string() })).default([]) as never,
      { reducer: (current, next) => [...current, ...next] },
    ) }),
    getResult: state => ({ deliverables: parseDeliverables(state.publishedRefs) }),
    tools: [{ tool: tool(
      async (_args, runtime: ToolRuntime) => new Command({ update: {
        publishedRefs: [{ uri: uris[published++] }],
        messages: [new ToolMessage({ name: 'publish_artifact', tool_call_id: runtime.toolCallId, content: 'Published' })],
      } }),
      { name: 'publish_artifact', description: 'Publish.', schema: z.object({}) },
    ) }],
  });
  const registry = compileAgentRegistry({ toolkits: [toolkit], capabilities: [{ name: 'general',
    description: 'Prepare reports.', uses: ['artifacts'], instructions: defineInstructionDocument({ content: 'Prepare and publish the report.' }),
  }] });
  const entryModel = { bindTools: () => ({ invoke: async () => new AIMessage({ content: 'Prepare report',
    tool_calls: [{ id: 'route', name: 'plan_request', args: { goal: 'Prepare report' } }],
  }) }) } as unknown as BaseChatModel;
  const subagent = new FakeToolCallingModel({ toolCalls: [[{ id: 'publish', name: 'publish_artifact', args: {} }], []] });
  let reviews = 0;
  const graph = createOrchestratorGraph({ models: { act: entryModel, subagent },
    runSupervisorRunner: withScriptedDelegation({ invoke: async input => input.mode === 'entry'
      ? { name: 'submit_plan', args: { tasks: [{ capability: 'general', objective: 'Prepare report' }] } }
      : { name: 'review_current', args: ++reviews === 1
        ? { completed: false, reason: 'The first report needs rework.' }
        : { completed: true, reason: 'The revised report is ready.', reply: 'Report complete.' } },
    }),
  });
  const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage('Prepare report')]), { configurable: { registry } });
  assert.equal(published, 2);
  assert.equal(result.messages.at(-1)?.text, 'Report complete.');
  assert.deepEqual(readCapabilityExecutions(result.messages).map(record => record.result.deliverables),
    uris.map(uri => [{ uri }]));
  assert.deepEqual(readReplyDeliverables(result.messages.at(-1)), [{ uri: uris[1] }]);

  const limitNode = createRunSupervisorNode({ models: { act: entryModel }, runSupervisorRunner: {
    invoke: async () => { throw new Error('Budget stop must not call Supervisor'); },
  } });
  const stopped = await limitNode({ ...result, runIterationCount: 1_000_000 } as OrchestratorStateType);
  const messages = (stopped.update as { messages: BaseMessage[] }).messages;
  assert.deepEqual(readReplyDeliverables(messages.at(-1)), [{ uri: uris[1] }]);
});

test('delegate_once attaches only this execution’s references without plan acceptance', async () => {
  const directURI = 'artifact://thread/direct/report';
  const oldURI = 'artifact://thread/old/report';
  const toolkit = defineToolkit({ name: 'artifacts', description: 'Publish files.',
    stateSchema: new StateSchema({ publishedRefs: new ReducedValue<Deliverable[], Deliverable[]>(
      stateZod.array(stateZod.object({ uri: stateZod.string() })).default([]) as never,
      { reducer: (current, next) => [...current, ...next] },
    ) }),
    getResult: state => ({ deliverables: parseDeliverables(state.publishedRefs) }),
    tools: [{ tool: tool(
      async (_args, runtime: ToolRuntime) => new Command({ update: {
        publishedRefs: [{ uri: directURI }],
        messages: [new ToolMessage({ name: 'publish_artifact', tool_call_id: runtime.toolCallId, content: 'Published' })],
      } }),
      { name: 'publish_artifact', description: 'Publish.', schema: z.object({}) },
    ) }],
  });
  const registry = compileAgentRegistry({ toolkits: [toolkit], capabilities: [{ name: 'general',
    description: 'Prepare reports.', uses: ['artifacts'], instructions: defineInstructionDocument({ content: 'Publish report.' }),
  }] });
  const answer = {
    bindTools: () => ({ invoke: async () => new AIMessage({ content: '',
      tool_calls: [{ id: 'direct-report', name: 'delegate_once', args: {
        capability: 'general', objective: 'Publish this report', briefing: 'Publish only this report.',
      } }],
    }) }),
    invoke: async () => new AIMessage({ content: 'Published.', additional_kwargs: {
      deliverables: [{ uri: 'https://example.com/invented' }],
      resultReferences: [{ id: 'invented', title: 'Invented', text: 'Not a runtime result' }],
    } }),
  } as unknown as BaseChatModel;
  const subagent = new FakeToolCallingModel({ toolCalls: [[{ id: 'publish', name: 'publish_artifact', args: {} }], []] });
  const graph = createOrchestratorGraph({ models: { act: answer, subagent },
    runSupervisorRunner: { async invoke() { throw new Error('Unexpected Supervisor call'); } },
  });
  const plan: RunSupervisorState = { runId: 'old', goal: 'Old report', plan: [
    { id: 'old-item', capability: 'general', objective: 'Old report', status: 'completed' },
  ] };
  const result = await graph.invoke({
    ...buildOrchestratorRunInput([...execution('old-call', 'old-item', oldURI, 'old'), new HumanMessage('Publish this report')]),
    runSupervisorState: plan,
  }, { configurable: { registry } });
  assert.deepEqual(readReplyDeliverables(result.messages.at(-1)), [{ uri: directURI }]);
  const receipt = result.messages.find(message => ToolMessage.isInstance(message) && message.name === 'delegate_once');
  assert.ok(receipt);
  const { delivery } = JSON.parse(receipt.text);
  assert.deepEqual(readReplyResultReferences(result.messages.at(-1)), [
    { id: delivery.id, title: delivery.task, text: delivery.text },
  ]);
  assert.deepEqual(result.runSupervisorState, plan);
  assert.equal(result.runDirectDelegation, null);
});
