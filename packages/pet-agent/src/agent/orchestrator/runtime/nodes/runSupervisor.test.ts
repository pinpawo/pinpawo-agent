import { getAgentMessageMetadata } from '../../../messages';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { Command, messagesStateReducer, StateGraph, START, END } from '@langchain/langgraph';
import type { AgentModels } from '../../../../types/agent';
import { defineInstructionDocument } from '../../../../types/capability';
import { setAgentMessageMetadata, queryAgentMessages } from '../../../messages';
import { compileAgentRegistry } from '../../registry';
import { createContextCompactionMessage } from '../../contextCompaction';
import { readCapabilityExecutions } from '../../executionMessages';
import { OrchestratorState, buildRunStateReset, type OrchestratorStateType } from '../../state';
import { createRunSupervisorNode } from './runSupervisor';
import { buildRunSupervisorInput } from '../../runSupervisor/input';
import { createCapabilityCatalog } from '../../runSupervisor/capabilityCatalog';
import { createCapabilityDisclosureState } from '../../runSupervisor/capabilityDisclosure';
import { withScriptedDelegation, scriptedSupervisorResult } from '../../runSupervisor/testing';
import { readCapabilityCall } from '../../runSupervisor/testingExecution';
import { capabilityResultMessage } from '../../runSupervisor/testing';

const models = { act: { invoke: () => { throw new Error('Unexpected model call'); } } } as unknown as AgentModels;
const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
  name: 'general', description: 'Execute work.', uses: [],
  instructions: defineInstructionDocument({ content: 'Execute the requested task.' }),
}] });
const options = { configurable: { registry } };
const tasks = [{ capability: 'general', objective: 'Prepare the document.' }, { capability: 'general', objective: 'Publish it.' }];
function state(): OrchestratorStateType {
  return { ...buildRunStateReset(), runId: 'r1', runUserRequest: 'Prepare and publish.',
    runSupervisorState: { runId: null, goal: null, plan: [] },
    messages: [new HumanMessage({ id: 'human', content: 'Prepare and publish.' }),
      new AIMessage({ content: '', tool_calls: [{ id: 'entry', name: 'plan_request', args: { goal: 'Prepare and publish.' } }] }),
      new ToolMessage({ name: 'plan_request', tool_call_id: 'entry', content: 'Handed off.' }),
    ].map((message) => setAgentMessageMetadata(message, { runId: 'r1' })),
    sessionToolAuthorizations: { generation: '', records: [] },
  };
}
function node(decision: import('../../runSupervisor/testing').ScriptedSupervisorDecision) {
  const supervisor = createRunSupervisorNode({ models, runSupervisorRunner: withScriptedDelegation({ invoke: async () => decision }) });
  return async (input: OrchestratorStateType, config: typeof options) => {
    let destination: string = END;
    const graph = new StateGraph(OrchestratorState)
      .addNode('runSupervisor', supervisor, { ends: ['capability', END] })
      .addNode('capability', () => { destination = 'capability'; return {}; })
      .addEdge(START, 'runSupervisor').addEdge('capability', END).compile();
    const result = await graph.invoke(input, config);
    return new Command({ goto: destination, update: result });
  };
}
function apply(input: OrchestratorStateType, command: Command): OrchestratorStateType {
  const update = command.update as Partial<OrchestratorStateType>;
  return { ...input, ...update, messages: messagesStateReducer(input.messages, update.messages ?? []) };
}
async function delivered() {
  const initial = state();
  const planned = apply(initial, await node({ name: 'submit_work', args: { source: 'plan', tasks } })(initial, options));
  const call = readCapabilityCall(planned);
  const delivery = { id: 'delivery', task: call.task, text: 'Draft saved; publication has not run.', scope: {
    lane: 'capability:general' as const, runId: planned.runId, delegationId: call.delegationId,
  } };
  return { ...planned, messages: [...planned.messages, capabilityResultMessage(planned, call, { status: 'returned', delivery })] };
}

test('control handoff goes straight to Capability with separate main and work records', async () => {
  const input = state();
  const command = await node({ name: 'submit_work', args: { source: 'plan', tasks } })(input, options);
  const next = apply(input, command);
  assert.deepEqual(command.goto, ['capability']);
  assert.equal(next.runSupervisorState.plan[0].status, 'pending');
  assert.equal(readCapabilityCall(next).task, tasks[0].objective);
  assert.equal(queryAgentMessages(next.messages).supervisor(next.runId).select().messages.length, 2);
  for (const key of ['proposal', 'pendingCall', 'nextAttempt', 'activeDelegation', 'messages', 'run']) {
    assert.equal(key in next.runSupervisorState, false);
  }
});

test('review accepts only current task and dispatches the next without another Supervisor call', async () => {
  const input = await delivered();
  const command = await node({ name: 'review_current', args: { completed: true, reason: 'Draft verified.' } })(input, options);
  const next = apply(input, command);
  assert.deepEqual(command.goto, ['capability']);
  assert.deepEqual(next.runSupervisorState.plan.map((task) => task.status), ['completed', 'pending']);
  assert.equal(readCapabilityCall(next).task, tasks[1].objective);
  assert.ok(next.messages.includes(input.messages.at(-1)!));
});

test('another delegation creates a new execution without rewriting the model briefing', async () => {
  const input = await delivered();
  const command = await node({ name: 'review_current', args: { completed: false, reason: 'Verify the document.' } })(input, options);
  const call = readCapabilityCall(apply(input, command));
  const previous = input.messages.filter((m) => AIMessage.isInstance(m) && m.tool_calls?.[0]?.name === 'delegate_capability').at(-1) as AIMessage;
  assert.notEqual(call.delegationId, (input.messages.at(-1) as ToolMessage).artifact.execution.delegationId);
  assert.equal(call.briefing, 'Execute the current objective.');
});

test('accepted A and pending B survive an answer and new run without a continuation object', async () => {
  const input = await delivered();
  const accepted = apply(input, await node({ name: 'review_current', args: { completed: true,
    reason: 'Draft verified.', reply: 'Choose a destination.' } })(input, options));
  const resumed = { ...accepted, ...buildRunStateReset(), runId: 'r2',
    runSupervisorState: { ...accepted.runSupervisorState, runId: 'r2' } };
  assert.deepEqual(resumed.runSupervisorState.plan.map((task) => task.status), ['completed', 'pending']);
  const next = apply(resumed, await node({ name: 'review_current', args: { reason: 'Proceed with publication.' } })(
    { ...resumed, runUserRequest: 'Publish now.' }, options));
  assert.equal(readCapabilityCall(next).task, tasks[1].objective);
});

test('natural question does not accept the returned task or erase its results', async () => {
  const input = await delivered();
  const next = apply(input, await node({ reply: 'Which destination?' })(input, options));
  assert.deepEqual(next.runSupervisorState, input.runSupervisorState);
  assert.equal(next.messages.at(-1)?.text, 'Which destination?');
});

test('Supervisor can mark a summarized delivery complete after raw execution messages leave context', async () => {
  const input = state();
  input.runSupervisorState = { runId: input.runId, goal: input.runUserRequest,
    plan: tasks.map((task, index) => ({ ...task, id: String(index), status: 'pending' })) };
  input.messages = [createContextCompactionMessage('Draft saved. Publication pending.', 12)];
  const next = apply(input, await node({ name: 'review_current',
    args: { completed: true, reason: 'Draft already saved.', reply: 'Choose a destination.' } })(input, options));
  assert.deepEqual(next.runSupervisorState.plan.map(task => task.status), ['completed', 'pending']);
  assert.deepEqual(readCapabilityExecutions(next.messages), []);
  assert.equal(next.runPendingDelegation, null);
  assert.equal(next.runIterationCount, 0);
});
