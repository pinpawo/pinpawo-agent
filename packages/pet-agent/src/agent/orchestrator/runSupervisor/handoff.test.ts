import { isDelegationBriefingMessage } from '../delegation';
import { readDelegationDeliveries, readCapabilityExecutions } from '../executionMessages';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { Command, END, MemorySaver, START, StateGraph } from '@langchain/langgraph';
import { ToolNode } from '@langchain/langgraph/prebuilt';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { createOrchestratorGraph } from '../runtime/graph';
import { buildOrchestratorRunInput, OrchestratorState, type OrchestratorStateType } from '../state';
import { createDelegateCapabilityTool } from './delegateCapabilityTool';
import { compileAgentRegistry } from '../registry';
import { buildReviewSpec } from '../../../types/reviewSpec';
import { defineInstructionDocument } from '../../../types/capability';

import {
  ENTRY_ROUTING_LANE,
  getAgentMessageMetadata,
  getAgentMessageLane,
  queryAgentMessages,
  setAgentMessageMetadata,
} from '../../messages';
import { readCapabilityCall } from './testingExecution';

class ScriptedModel extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  readonly bindings: unknown[][] = [];
  readonly modelTurns: BaseMessage[][] = [];
  private index = 0;
  private readonly responses: AIMessage[];
  private readonly continuations = new Set<AIMessage>();
  constructor(responses: AIMessage[]) {
    super({});
    // Existing scenarios describe a decision plus its chosen next action.
    // Expand that notation into actual separate model turns.
    this.responses = responses.flatMap((message) => {
      const control = message.tool_calls?.[0];
      if (!control || !['submit_plan', 'adjust_plan', 'review_current'].includes(control.name)) return [message];
      const { reply, ...args } = control.args;
      const followUp = reply ? new AIMessage(String(reply)) : call('delegate_capability', { briefing: 'Execute the current objective.' }, `${control.id}:execute`);
      this.continuations.add(followUp);
      if (control.name === 'review_current' && args.completed === undefined) return [followUp];
      return [call(control.name, args, control.id!), followUp];
    });
  }
  _llmType() { return 'handoff-scripted'; }
  bindTools(tools: unknown[]) { this.bindings.push(tools); return this; }
  async _generate(messages: BaseMessage[]) {
    this.modelTurns.push([...messages]);
    const message = this.responses[this.index++];
    if (message && !this.continuations.has(message)) this.inputs.push(messages);
    if (!message) throw new Error('Unexpected extra model invocation');
    return { generations: [{ message, text: message.text }] };
  }
}
const task = { capability: 'general', objective: 'Inspect the repository.' };
function call(name: string, args: Record<string, unknown>, id: string) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
}
function entryRoutingRecords(messages: readonly BaseMessage[]) {
  const isRoutingTool = (name?: string) => name === 'plan_request' || name === 'continue';
  return messages.filter((message) => ToolMessage.isInstance(message) ? isRoutingTool(message.name)
    : AIMessage.isInstance(message) && message.tool_calls?.some((call) => isRoutingTool(call.name)));
}
function entryResolvedGoal(messages: readonly BaseMessage[], runId: string) {
  const context = messages.find(message => message.id === `supervisor-context:${runId}`);
  const goal = context?.text.match(/<run_user_request\b[^>]*\bsource="entry_answer"[^>]*>\s*<request>\s*<!\[CDATA\[([\s\S]*?)\]\]>/)?.[1];
  assert.ok(goal, 'Supervisor receives an Entry Answer goal frame');
  return goal.trim();
}
const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
  name: 'general', description: 'Inspect repositories.', uses: [],
  instructions: defineInstructionDocument({ content: 'Inspect the repository and report evidence.' }),
}] });
function setup(checkpointer = new MemorySaver()) {
  const supervisor = new ScriptedModel([
    call('submit_plan', { tasks: [task] }, 'plan-call'),
    call('review_current', { completed: true, reason: 'Inspected.', reply: 'Inspection complete.' }, 'review-call'),
  ]);
  const executor = new ScriptedModel([new AIMessage({ content: 'Repository inspection evidence.' })]);
  const entry = new ScriptedModel([call('plan_request', { goal: task.objective }, 'entry-call')]);
  const config = { models: { act: supervisor, answer: entry, subagent: executor }, checkpoint: checkpointer };
  return { supervisor, executor, config, graph: createOrchestratorGraph(config) };
}

test('real control handoff returns evidence to main and retains separate Supervisor work', async () => {
  const { graph, supervisor, executor, config } = setup();
  const output = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    configurable: { thread_id: 'real-handoff', registry },
  });
  assert.equal(executor.inputs.length, 1);
  assert.equal(supervisor.inputs.length, 2);
  assert.equal(supervisor.modelTurns.length, 4, 'plan → execute → review → natural reply');
  assert.equal(queryAgentMessages(output.messages).main().select().messages.filter((message) => AIMessage.isInstance(message)
    && !message.tool_calls?.length && message.text === 'Inspection complete.').length, 1);
  const boundary = supervisor.inputs[1];
  const result = boundary.find((message) => ToolMessage.isInstance(message) && message.name === 'delegate_capability');
  assert.ok(result);
  assert.equal(JSON.parse(result.text).delivery.text, 'Repository inspection evidence.');
  assert.equal(boundary.filter((message) => message.text.includes('Repository inspection evidence.')).length, 1);
  assert.equal(output.messages.some((message) => ToolMessage.isInstance(message) && message.name === 'delegate_capability'), true);
  assert.equal(readDelegationDeliveries(output.messages).length, 1);
  assert.equal(output.runSupervisorState.plan[0].status, 'completed');
  assert.equal(output.messages.at(-1)?.text, 'Inspection complete.');
  assert.equal('runCapabilityState' in output, false);
  assert.equal(output.messages.some(message => getAgentMessageLane(message)?.startsWith('capability:')), false);
  const saved = (await graph.getState({ configurable: { thread_id: 'real-handoff' } })).values;
  assert.equal(saved.messages.some((message: BaseMessage) => getAgentMessageLane(message)?.startsWith('capability:')), false);
  assert.equal(saved.runSupervisorState.plan.some((task: object) => 'delegation' in task), false);
  let childOutputSaved = false;
  for await (const entry of config.checkpoint.list({ configurable: { thread_id: 'real-handoff' } })) {
    if (!entry.config.configurable?.checkpoint_ns?.startsWith('capability:')) continue;
    const messages = entry.checkpoint.channel_values.messages as BaseMessage[] | undefined;
    childOutputSaved ||= messages?.some(message => AIMessage.isInstance(message) && message.text === 'Repository inspection evidence.') ?? false;
  }
  assert.equal(childOutputSaved, true, 'native child namespace owns the execution transcript');
});

test('Supervisor settles an independent delegation without reading or changing a saved plan', async () => {
  const executor = new ScriptedModel([new AIMessage('Independent execution evidence.')]);
  const delegate = createDelegateCapabilityTool({ models: { act: executor, subagent: executor } });
  const graph = new StateGraph(OrchestratorState)
    .addNode('capability', new ToolNode([delegate], { handleToolErrors: false }))
    .addEdge(START, 'capability').addEdge('capability', END).compile();
  const savedPlan = { runId: 'old-run', goal: 'Another goal', plan: [
    { id: 'unrelated-task', capability: 'unavailable', objective: 'Unrelated task', status: 'pending' as const },
  ] };
  const output = await graph.invoke({
    ...buildOrchestratorRunInput([new HumanMessage(task.objective), call('delegate_capability', { briefing: 'Inspect only the version marker.' }, 'independent')]),
    runSupervisorState: savedPlan,
    runDelegationTarget: { callId: 'independent', userRequest: task.objective,
      item: { id: 'independent-item', ...task, status: 'pending' } },
  }, { configurable: { thread_id: 'standalone-delegation', registry } });
  assert.deepEqual(output.runSupervisorState, savedPlan);
  assert.equal(output.runIterationCount, 1);
  assert.equal(executor.inputs.length, 1);
  const receipt = output.messages.at(-1);
  assert.ok(ToolMessage.isInstance(receipt));
  assert.equal(receipt.tool_call_id, 'independent');
  assert.equal(receipt.name, 'delegate_capability');
  assert.equal(output.runDelegationTarget, null);
  assert.equal(JSON.parse(receipt.text).delivery.text, 'Independent execution evidence.');
  assert.equal(receipt.artifact.execution.planItemId, 'independent-item');
  assert.equal(receipt.artifact.execution.delegationId, getAgentMessageMetadata(receipt).delegationId);
});

test('restart after dispatch restores pending call without repeating the planning model', async () => {
  const { graph, config, supervisor, executor } = setup();
  const options = { configurable: { thread_id: 'pending-handoff', registry } };
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    ...options, interruptBefore: ['capability'],
  });
  const checkpoint = await graph.getState(options);
  const dispatched = readCapabilityCall(checkpoint.values);
  assert.ok(dispatched.id);
  assert.equal(queryAgentMessages(checkpoint.values.messages).supervisor(checkpoint.values.runId).select().messages
    .some((message) => HumanMessage.isInstance(message)), false);
  assert.equal(executor.inputs.length, 0);
  assert.equal(supervisor.inputs.length, 1);
  const rebuilt = createOrchestratorGraph(config);
  const output = await rebuilt.invoke(null, options);
  assert.equal(executor.inputs.length, 1);
  assert.equal(supervisor.inputs.length, 2);
  assert.equal(output.runSupervisorState.plan[0].status, 'completed');
  await rebuilt.invoke(null, options);
  assert.equal(executor.inputs.length, 1);
});

test('fresh run preserves Root facts without inheriting Supervisor work or deduplicating reused Entry call IDs', async () => {
  const checkpointer = new MemorySaver();
  const first = setup(checkpointer);
  const options = { configurable: { thread_id: 'session-two-runs', registry } };
  const firstOutput = await first.graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  const second = setup(checkpointer);
  const secondOutput = await second.graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  assert.notEqual(secondOutput.runId, firstOutput.runId);
  assert.equal(readDelegationDeliveries(secondOutput.messages).length, 2);
  const executions = readCapabilityExecutions(secondOutput.messages);
  assert.equal(new Set(executions.map(record => record.call.id)).size, 2, 'reused provider IDs remain distinct across runs');
  const entryResults = secondOutput.messages.filter((message): message is ToolMessage => ToolMessage.isInstance(message) && message.name === 'plan_request');
  assert.equal(entryResults.length, 2);
  assert.equal(new Set(entryResults.map(message => message.tool_call_id)).size, 2);
  assert.ok(second.supervisor.inputs[0].some((message) => message.text === 'Inspection complete.'));
  assert.equal(second.supervisor.inputs[0].some((message) => getAgentMessageMetadata(message).lane === 'supervisor'
    && getAgentMessageMetadata(message).runId === firstOutput.runId), false);
  assert.equal(secondOutput.messages.some((message) => getAgentMessageMetadata(message).lane === 'supervisor'
    && getAgentMessageMetadata(message).runId === firstOutput.runId), false, 'earlier Supervisor work is not retained');
  assert.equal(second.supervisor.inputs[0].some((message) => AIMessage.isInstance(message)
    && message.tool_calls?.some((call) => call.name === 'delegate_capability')), true);
});

test('unfinished task resumes in a new run from Root evidence, not the old Supervisor transcript', async () => {
  const { config } = setup();
  const firstSupervisor = new ScriptedModel([
    call('submit_plan', { tasks: [task] }, 'plan-question'),
    new AIMessage({ content: 'Which detail should be checked next?' }),
  ]);
  const options = { configurable: { thread_id: 'unfinished-new-run', registry } };
  const first = await createOrchestratorGraph({ ...config, models: { ...config.models, act: firstSupervisor } })
    .invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  assert.equal(first.runSupervisorState.plan[0].status, 'pending');
  const nextSupervisor = new ScriptedModel([new AIMessage({ content: 'I have the earlier evidence and your new guidance.' })]);
  const second = await createOrchestratorGraph({ ...config, models: { ...config.models, act: nextSupervisor, answer: new ScriptedModel([call('continue', {}, 'continue-entry')]) } })
    .invoke(buildOrchestratorRunInput([new HumanMessage('Check compatibility next.')]), options);
  assert.notEqual(second.runId, first.runId);
  assert.equal('runCapabilityState' in second, false);
  assert.notEqual(second.taskId, first.taskId);
  // The plan facts survive the boundary; continue adopts them into the new run.
  assert.deepEqual({ goal: second.runSupervisorState.goal, plan: second.runSupervisorState.plan },
    { goal: first.runSupervisorState.goal, plan: first.runSupervisorState.plan });
  assert.equal(second.runSupervisorState.runId, second.runId);
  const messages = nextSupervisor.inputs[0];
  assert.ok(messages.some((message) => message.text.includes('Repository inspection evidence.')));
  assert.ok(messages.some((message) => HumanMessage.isInstance(message) && message.text === 'Check compatibility next.'));
  assert.equal(entryResolvedGoal(messages, second.runId), first.runSupervisorState.goal,
    'continue adopts the earlier goal rather than relabeling the latest human utterance');
  assert.ok(messages.some((message) => ToolMessage.isInstance(message) && message.name === 'delegate_capability'));
  assert.deepEqual(entryRoutingRecords(messages), [], 'Supervisor sees neither previous plan_request nor current continue');
  const planFacts = messages.at(-1)?.text.match(/<supervisor_plan>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/supervisor_plan>/)?.[1];
  assert.ok(planFacts);
  assert.deepEqual(JSON.parse(planFacts), second.runSupervisorState);
  const routing = entryRoutingRecords(second.messages);
  assert.deepEqual(routing.slice(0, 2).map(message => message.toDict()), entryRoutingRecords(first.messages).map(message => message.toDict()));
  const [callToContinue, continueReceipt] = routing.slice(2);
  assert.ok(AIMessage.isInstance(callToContinue) && ToolMessage.isInstance(continueReceipt));
  assert.equal(callToContinue.tool_calls?.[0]?.name, 'continue');
  assert.equal(continueReceipt.name, 'continue');
  assert.equal(continueReceipt.tool_call_id, callToContinue.tool_calls?.[0]?.id);
  for (const message of routing) {
    assert.equal(getAgentMessageLane(message), ENTRY_ROUTING_LANE);
  }
  assert.equal(messages.some((message) => AIMessage.isInstance(message)
    && message.tool_calls?.some((call) => call.id === 'call-question')), false);
});

test('Entry continue executes unfinished work in a fresh private scope', async () => {
  const { config } = setup();
  const firstSupervisor = new ScriptedModel([
    call('submit_plan', { tasks: [task] }, 'plan-first'),
    new AIMessage('Verification remains; waiting for your input.'),
  ]);
  const options = { configurable: { thread_id: 'continue-fresh-executor', registry } };
  const first = await createOrchestratorGraph({ ...config, models: { ...config.models, act: firstSupervisor } })
    .invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  const nextSupervisor = new ScriptedModel([
    call('review_current', { completed: false, reason: 'Finish verification.' }, 'retry-next-run'),
    call('review_current', { completed: true, reason: 'Verification passed.', reply: 'Done.' }, 'accept-next-run'),
  ]);
  const executor = new ScriptedModel([new AIMessage('Fresh verification passed.')]);
  const second = await createOrchestratorGraph({ ...config, models: {
    act: nextSupervisor, subagent: executor, answer: new ScriptedModel([call('continue', {}, 'entry-continue')]),
  } }).invoke(buildOrchestratorRunInput([new HumanMessage('Continue with verification.')]), options);
  const before = readDelegationDeliveries(first.messages)[0].scope;
  const after = readDelegationDeliveries(second.messages).at(-1)!.scope;
  assert.notEqual(after.runId, before.runId);
  assert.notEqual(after.delegationId, before.delegationId);
  assert.equal(second.runSupervisorState.plan[0].id, first.runSupervisorState.plan[0].id);
  assert.equal(second.runSupervisorState.plan[0].status, 'completed');
  assert.equal(executor.inputs.length, 1);
  // The executor's goal context is the plan goal carried by continue, not this
  // run's continuation utterance.
  const briefing = executor.inputs[0].find(isDelegationBriefingMessage);
  assert.ok(briefing);
  const goalContext = briefing.text.slice(briefing.text.indexOf('<run_user_request'), briefing.text.indexOf('</run_user_request>'));
  assert.ok(goalContext.includes(first.runSupervisorState.goal!));
  assert.equal(goalContext.includes('Continue with verification.'), false);
  assert.equal(executor.inputs[0].some((message) => {
    const metadata = getAgentMessageMetadata(message);
    return metadata.lane === 'capability:general' && metadata.runId === before.runId;
  }), false);
  assert.equal(second.messages.some(message => getAgentMessageLane(message)?.startsWith('capability:')), false);
});

test('root stream retains node-level Capability model visibility after tool handoff', async () => {
  const { graph } = setup();
  const run = await graph.streamEvents(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    version: 'v3', configurable: { thread_id: 'handoff-stream', registry },
  });
  let capabilityModelEvents = 0;
  for await (const event of run) {
    if (event.method === 'messages' && event.params.namespace?.some((part) => part.startsWith('capability:'))) {
      capabilityModelEvents += 1;
    }
  }
  await run.output;
  assert.ok(capabilityModelEvents > 0, 'Capability messages must reach the native root stream');
});

test('committed result survives restart without repeating Capability execution', async () => {
  const { graph, config, supervisor, executor } = setup();
  const options = { configurable: { thread_id: 'completed-call-handoff', registry } };
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    ...options, interruptAfter: ['capability'],
  });
  const checkpoint = await graph.getState(options);
  assert.equal(checkpoint.values.runSupervisorState.plan[0].status, 'pending');
  assert.ok(checkpoint.values.messages.some((message: BaseMessage) =>
    ToolMessage.isInstance(message) && message.name === 'delegate_capability'));
  assert.equal(executor.inputs.length, 1);
  assert.equal(supervisor.inputs.length, 1);
  await createOrchestratorGraph(config).invoke(null, options);
  assert.equal(executor.inputs.length, 1);
  assert.equal(supervisor.inputs.length, 2);
});

test('Capability interrupt resumes the same pending tool call through a rebuilt graph', async () => {
  const { config, supervisor } = setup();
  let effects = 0;
  const checked = tool(() => {
    effects += 1;
    return 'Checked once.';
  }, { name: 'check_repository', description: 'Check with approval.', schema: z.object({}) });
  const reviewedRegistry = compileAgentRegistry({
    toolkits: [{ name: 'checks', description: 'Checks.', tools: [{ tool: checked, review: { request: () => buildReviewSpec({
      view: { kind: 'plain', body: 'Approve inspection?' },
      options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }],
    }) } }] }],
    capabilities: [{ name: 'general', description: 'Inspect.', uses: ['checks'],
      instructions: defineInstructionDocument({ content: 'Inspect with check_repository.' }) }],
  });
  const executor = new ScriptedModel([
    call('check_repository', {}, 'inner-check'), new AIMessage({ content: 'Approved inspection evidence.' }),
  ]);
  const graphConfig = { ...config, models: { ...config.models, subagent: executor } };
  const graph = createOrchestratorGraph(graphConfig);
  const options = { configurable: { thread_id: 'review-handoff', registry: reviewedRegistry, reviewCapabilities: { humanReview: true, sessionAuthorization: false },
    globalReviewPolicy: { mode: 'require_authorization' } } };
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  const paused = await graph.getState(options);
  const dispatched = readCapabilityCall(paused.values);
  assert.ok(dispatched.id);
  assert.equal(effects, 0);
  assert.equal(supervisor.inputs.length, 1);
  const output = await createOrchestratorGraph(graphConfig).invoke(new Command({ resume: { decisions: [{ reviewId: 'tool-review:check_repository:inner-check', selectedOptionId: 'approve' }] } }), options);
  assert.equal(effects, 1);
  assert.equal(supervisor.inputs.length, 2);
  assert.equal(readDelegationDeliveries(output.messages).length, 1);
  assert.equal(supervisor.inputs[1].filter((message) => ToolMessage.isInstance(message)
    && message.name === 'delegate_capability').length, 1);
});

test('multiple attempts keep both actual main tool results in one run', async () => {
  const { config } = setup();
  const supervisor = new ScriptedModel([
    call('submit_plan', { tasks: [task] }, 'plan-attempts'),
    call('review_current', { completed: false, reason: 'Verify the missing detail.' }, 'review-incomplete'),
    call('review_current', { completed: true, reason: 'Both results verified.', reply: 'Done.' }, 'review-complete'),
  ]);
  const executor = new ScriptedModel([
    new AIMessage({ content: 'First attempt evidence.' }), new AIMessage({ content: 'Second attempt evidence.' }),
  ]);
  const output = await createOrchestratorGraph({ ...config, models: { ...config.models, act: supervisor, subagent: executor } })
    .invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
      configurable: { thread_id: 'multiple-attempts', registry },
    });
  const results = supervisor.inputs.at(-1)!.filter((message) => ToolMessage.isInstance(message)
    && message.name === 'delegate_capability') as ToolMessage[];
  assert.equal(new Set(results.map((message) => message.tool_call_id)).size, 2);
  assert.deepEqual(results.map((message) => JSON.parse(message.text).delivery.text),
    ['First attempt evidence.', 'Second attempt evidence.']);
  assert.equal(new Set(readDelegationDeliveries(output.messages).map((delivery) => delivery.scope.delegationId)).size, 2);
  assert.equal(executor.inputs[1].some(message => message.text === 'First attempt evidence.'), false);
  assert.ok(executor.inputs[1].some(message => ToolMessage.isInstance(message) && message.name === 'delegate_capability' && JSON.parse(message.text).delivery?.text === 'First attempt evidence.'));
});

test('missing delivery checkpoints an error result, leaves the plan untouched and lets Supervisor retry', async () => {
  const { config } = setup();
  const supervisor = new ScriptedModel([
    call('submit_plan', { tasks: [task] }, 'plan-missing'),
    call('review_current', { completed: false, reason: 'Produce the missing inspection report.' }, 'retry-missing'),
    call('review_current', { completed: true, reason: 'New report verified.', reply: 'Done.' }, 'accept-retry'),
  ]);
  const executor = new ScriptedModel([new AIMessage(''), new AIMessage('Fresh inspection evidence.')]);
  const graph = createOrchestratorGraph({ ...config, models: { ...config.models, act: supervisor, subagent: executor } });
  const options = { configurable: { thread_id: 'missing-delivery-retry', registry } };
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    ...options, interruptBefore: ['capability'],
  });
  const dispatched = await graph.getState(options);
  await graph.invoke(null, { ...options, interruptBefore: ['runSupervisor'] });
  const failed = await graph.getState(options);
  assert.deepEqual(failed.values.runSupervisorState, dispatched.values.runSupervisorState);
  assert.equal(failed.values.runIterationCount, 1);
  assert.equal(failed.values.runTerminalError, null);
  assert.equal('sessionDelegationResults' in failed.values, false);
  assert.equal('taskPauseInterrupt' in failed.values, false);
  const failedMessage = failed.values.messages.at(-1) as ToolMessage;
  assert.equal(failedMessage.status, 'error');
  assert.equal(failedMessage.tool_call_id, readCapabilityCall(dispatched.values).id);
  assert.equal(readCapabilityExecutions(failed.values.messages).at(-1)?.result?.status, 'missing_deliverable');
  const output = await graph.invoke(null, options);
  const executions = readCapabilityExecutions(output.messages);
  assert.deepEqual(executions.map(({ result }) => result?.status), ['missing_deliverable', 'returned']);
  assert.notEqual(executions[0].call.id, executions[1].call.id);
  assert.notEqual(executions[0].execution.delegationId, executions[1].execution.delegationId);
  assert.equal(output.runSupervisorState.plan[0].status, 'completed');
  assert.equal(output.runIterationCount, 2);
  assert.equal(executor.inputs.length, 2);
});

test('Supervisor restarts from the resolved goal and selects only history without an Entry routing label', async () => {
  const { config, executor } = setup();
  const supervisor = new ScriptedModel([
    // This provider reuses the current Entry ID. Hiding it from the model
    // must not free it for use by a new Supervisor call in canonical history.
    call('submit_plan', { tasks: [task] }, 'entry-call'),
    call('review_current', { completed: true, reason: 'Inspected.', reply: 'Inspection complete.' }, 'review-call'),
  ]);
  const graphConfig = { ...config, models: { ...config.models, act: supervisor } };
  const graph = createOrchestratorGraph(graphConfig);
  const options = { configurable: { thread_id: 'entry-canonical-state', registry } };
  const priorPlanCall = new AIMessage({ id: 'untagged-call', content: '',
    tool_calls: [{ name: 'plan_request', args: { goal: 'List earlier references.' }, id: 'old-plan' }],
  });
  const priorPlanReceipt = new ToolMessage({ id: 'untagged-receipt', name: 'plan_request', tool_call_id: 'old-plan', content: 'Handed off.' });
  const differentRouting = { lane: ENTRY_ROUTING_LANE, runId: 'previous-run' };
  const differentRoutingCall = setAgentMessageMetadata(call('another_routing_name', {}, 'reused-id'), differentRouting);
  const differentRoutingReceipt = setAgentMessageMetadata(new ToolMessage({
    name: 'another_routing_name', tool_call_id: 'reused-id', content: 'A labeled earlier routing receipt.',
  }), differentRouting);
  const priorLookup = call('lookup_reference', {}, 'reused-id');
  const priorLookupReceipt = new ToolMessage({ name: 'lookup_reference', tool_call_id: 'reused-id', content: 'Found the earlier checklist.' });
  const priorReply = new AIMessage('The earlier checklist is ready.');
  const rawRequest = 'Go ahead with the new inspection.';
  const fresh = buildOrchestratorRunInput([new HumanMessage(rawRequest)]);
  await graph.invoke({
    ...fresh,
    messages: [priorPlanCall, priorPlanReceipt, differentRoutingCall, differentRoutingReceipt,
      priorLookup, priorLookupReceipt, priorReply, ...fresh.messages],
    runSupervisorState: { runId: 'previous-run', goal: 'List earlier references.', plan: [
      { id: 'old-item', capability: 'general', objective: 'Check earlier references.', status: 'pending' },
    ] },
  }, { ...options, interruptBefore: ['runSupervisor'] });
  const saved = await graph.getState(options);
  const [routingCall, confirmation] = saved.values.messages.slice(-2);
  assert.ok(AIMessage.isInstance(routingCall) && ToolMessage.isInstance(confirmation));
  assert.equal(confirmation.name, 'plan_request');
  assert.equal(confirmation.tool_call_id, routingCall.tool_calls?.[0]?.id);
  assert.equal(confirmation.tool_call_id, 'entry-call');
  for (const message of [routingCall, confirmation]) {
    assert.equal(getAgentMessageLane(message), ENTRY_ROUTING_LANE);
  }
  assert.equal(saved.values.runUserRequest, task.objective);
  assert.deepEqual(saved.values.runSupervisorState, { runId: null, goal: null, plan: [] });
  assert.equal(supervisor.inputs.length, 0);
  const output = await createOrchestratorGraph(graphConfig).invoke(null, options);
  assert.equal(output.runSupervisorState.goal, saved.values.runUserRequest);
  assert.equal(output.runId, saved.values.runId);
  assert.equal(executor.inputs.length, 1);
  const savedRouting = entryRoutingRecords(saved.values.messages);
  assert.equal(savedRouting.length, 4);
  assert.deepEqual(entryRoutingRecords(output.messages).map(message => message.toDict()), savedRouting.map(message => message.toDict()));
  for (const turn of supervisor.modelTurns) {
    assert.deepEqual(entryRoutingRecords(turn).map(message => message.id), [priorPlanCall.id, priorPlanReceipt.id],
      'old untagged records are unchanged; only the tagged pair is omitted');
    assert.equal(turn.some(message => AIMessage.isInstance(message)
      && message.tool_calls?.some(call => call.name === 'another_routing_name')), false);
    assert.equal(turn.some(message => ToolMessage.isInstance(message) && message.name === 'another_routing_name'), false);
    assert.ok(turn.some(message => AIMessage.isInstance(message) && message.tool_calls?.some(call =>
      call.name === 'lookup_reference' && call.id === 'reused-id')));
    assert.ok(turn.some(message => ToolMessage.isInstance(message) && message.name === 'lookup_reference'
      && message.tool_call_id === 'reused-id' && message.text === priorLookupReceipt.text));
    assert.ok(turn.some(message => AIMessage.isInstance(message) && message.text === priorReply.text));
  }
  assert.equal(entryResolvedGoal(supervisor.inputs[0], output.runId), task.objective);
  assert.ok(supervisor.inputs[0].some(message => HumanMessage.isInstance(message) && message.text === rawRequest));
  assert.doesNotMatch(supervisor.inputs[0].at(-1)!.text, /<supervisor_plan>/);
  const planCall = supervisor.modelTurns[1].flatMap(message => AIMessage.isInstance(message) ? message.tool_calls ?? [] : [])
    .find(call => call.name === 'submit_plan');
  assert.ok(planCall?.id);
  assert.notEqual(planCall.id, confirmation.tool_call_id);
  assert.ok(supervisor.modelTurns[1].some(message => ToolMessage.isInstance(message) && message.name === 'submit_plan'
    && message.tool_call_id === planCall.id));
});

test('checkpointed Supervisor reply publishes once after restart without a reply state slot', async () => {
  const { graph, config, supervisor, executor } = setup();
  const options = { configurable: { thread_id: 'reply-from-messages', registry } };
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  const saved = await graph.getState(options);
  assert.equal('runSupervisorReply' in saved.values, false);
  const output = await createOrchestratorGraph(config).invoke(null, options);
  assert.equal(supervisor.inputs.length, 2);
  assert.equal(executor.inputs.length, 1);
  const replies = queryAgentMessages(output.messages).main().select().messages.filter((message) => message.text === 'Inspection complete.');
  assert.equal(replies.length, 1);
  assert.equal(getAgentMessageMetadata(replies[0]).runId, output.runId);
});

test('Entry and preparation failures use the same checkpointed error exit as execution', async () => {
  for (const failedNode of ['entryAnswer', 'prepare']) {
    const { config } = setup();
    const graph = createOrchestratorGraph({ ...config, models: { ...config.models, answer: new ScriptedModel([]) } });
    const options = { configurable: { thread_id: `node-failure:${failedNode}`, registry } };
    const input = failedNode === 'prepare' ? { messages: [new HumanMessage('Uninitialized')] }
      : buildOrchestratorRunInput([new HumanMessage(task.objective)]);
    await assert.rejects(graph.invoke(input, options), /initialized|Unexpected extra model invocation/);
    const saved = await graph.getState(options);
    assert.equal(saved.values.runTerminalError?.node, failedNode);
    assert.deepEqual(saved.next, ['throwRunFailure']);
    assert.equal(saved.values.runSupervisorState.plan.length, 0);
  }
});

test('Entry continue adopts the saved plan and its earlier evidence instead of replacing it', async () => {
  const { graph, config } = setup();
  const options = { configurable: { thread_id: 'entry-continue-saved-plan', registry } };
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), { ...options, interruptAfter: ['capability'] });
  const saved = await graph.getState(options);
  const executor = new ScriptedModel([]);
  const entry = new ScriptedModel([call('continue', {}, 'entry-continue')]);
  const supervisor = new ScriptedModel([
    call('review_current', { completed: true, reason: 'Previous evidence verified.', reply: 'Done.' }, 'accept-old-evidence'),
  ]);
  const output = await createOrchestratorGraph({ ...config, models: { act: supervisor, answer: entry, subagent: executor } })
    .invoke(buildOrchestratorRunInput([new HumanMessage('Continue.')]), options);
  assert.equal(entry.inputs.length, 1);
  assert.equal(executor.inputs.length, 0);
  assert.equal(output.runSupervisorState.plan[0].id, saved.values.runSupervisorState.plan[0].id);
  assert.equal(output.runSupervisorState.plan[0].status, 'completed');
});


test('Entry retries a failed tool with the same provider call ID using full native ToolNode state', async () => {
  const { config, supervisor, executor } = setup();
  const entry = new ScriptedModel([
    call('continue', {}, 'reused-call'),
    call('plan_request', { goal: task.objective }, 'reused-call'),
  ]);
  const output = await createOrchestratorGraph({ ...config, models: { ...config.models, answer: entry } }).invoke(
    buildOrchestratorRunInput([new HumanMessage(task.objective)]),
    { configurable: { thread_id: 'entry-retry', registry } },
  );
  assert.equal(entry.inputs.length, 2);
  assert.ok(entry.inputs[1].some(m => ToolMessage.isInstance(m) && m.name === 'continue' && m.status === 'error'));
  const results = output.messages.filter((m): m is ToolMessage => ToolMessage.isInstance(m) && ['continue', 'plan_request'].includes(m.name!));
  // Only the handoff pair is committed from Entry to Root; the failed call is local exploration.
  assert.equal(results.length, 1);
  assert.notEqual(results[0].tool_call_id, (entry.inputs[1].at(-1) as ToolMessage).tool_call_id);
  assert.equal(executor.inputs.length, 1);
  assert.equal(supervisor.inputs.length, 2);
});


test('each task receives an independent execution and earlier results through ToolMessages', async () => {
  const { config } = setup();
  const supervisor = new ScriptedModel([
    call('submit_plan', { tasks: [task, { ...task, objective: 'Verify compatibility.' }] }, 'two-tasks'),
    call('review_current', { completed: true, reason: 'Inspection verified.' }, 'accept-first'),
    call('review_current', { completed: true, reason: 'Compatibility verified.', reply: 'Done.' }, 'accept-second'),
  ]);
  const executor = new ScriptedModel([new AIMessage('Inspection evidence.'), new AIMessage('Compatibility evidence.')]);
  const output = await createOrchestratorGraph({ ...config, models: { ...config.models, act: supervisor, subagent: executor } })
    .invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
      configurable: { thread_id: 'task-owned-delegations', registry },
    });
  const executions = readCapabilityExecutions(output.messages);
  assert.equal(new Set(executions.map(({ execution }) => execution.delegationId)).size, 2);
  assert.equal(output.runSupervisorState.plan.some(task => 'delegation' in task), false);
  assert.equal(executor.inputs[1].some(message => getAgentMessageLane(message)?.startsWith('capability:')), false);
  assert.equal(output.messages.some(message => getAgentMessageLane(message)?.startsWith('capability:')), false);
  const lastInput = supervisor.inputs.at(-1)!;
  for (const evidence of ['Inspection evidence.', 'Compatibility evidence.']) {
    assert.equal(lastInput.filter(message => message.text.includes(evidence)).length, 1);
  }
});


test('Supervisor progressively discloses each independent invocation through its own briefing', async () => {
  const { config } = setup();
  const nextStep = 'The source is verified. Check only the compatibility gap and return the comparison.';
  const supervisor = new ScriptedModel([
    call('submit_plan', { tasks: [task] }, 'plan'),
    call('delegate_capability', { briefing: nextStep }, 'next-step'),
    call('review_current', { completed: true, reason: 'Comparison checked.', reply: 'Done.' }, 'accept'),
  ]);
  const executor = new ScriptedModel([new AIMessage('Source verified.'), new AIMessage('Comparison complete.')]);
  const output = await createOrchestratorGraph({ ...config, models: { ...config.models, act: supervisor, subagent: executor } })
    .invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
      configurable: { thread_id: 'progressive-briefing', registry },
    });
  const executions = readCapabilityExecutions(output.messages);
  assert.equal(executions.length, 2);
  assert.notEqual(executions[0].execution.delegationId, executions[1].execution.delegationId);
  assert.equal(executions[1].execution.planItemId, executions[0].execution.planItemId);
  assert.equal(executions[1].execution.briefing, nextStep);
  assert.equal(executor.inputs[0].some(message => message.text.includes(nextStep)), false);
  assert.equal(executor.inputs[1].filter(message => message.text.includes(nextStep)).length, 1);
  assert.equal(executor.inputs[1].some(message => AIMessage.isInstance(message) && message.text === 'Source verified.'), false);
  assert.ok(supervisor.inputs[1].some(message => ToolMessage.isInstance(message)
    && message.name === 'delegate_capability' && JSON.parse(message.text).delivery.text === 'Source verified.'));
  assert.equal(output.runSupervisorState.plan[0].status, 'completed');
});

for (const decision of ['approve', 'reject'] as const) {
  test(`Supervisor settles a direct delegation with native review: ${decision}`, async () => {
    let effects = 0;
    const checked = tool(() => {
      effects++;
      return 'Checked once.';
    }, { name: 'check_repository', description: 'Check with approval.', schema: z.object({}) });
    const reviewedRegistry = compileAgentRegistry({
      toolkits: [{ name: 'checks', description: 'Checks.', tools: [{ tool: checked, review: { request: () => buildReviewSpec({
        view: { kind: 'plain', body: 'Approve inspection?' },
        options: [
          { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
          { id: 'reject', label: 'Reject', decision: { type: 'reject' } },
        ],
      }) } }] }],
      capabilities: [{ name: 'general', description: 'Inspect.', uses: ['checks'],
        instructions: defineInstructionDocument({ content: 'Inspect with check_repository.' }) }],
    });
    const answer = new ScriptedModel([
      call('delegate_once', { ...task, briefing: 'Check this repository once.' }, 'direct-review'),
    ]);
    const supervisor = new ScriptedModel([new AIMessage('Approved inspection complete.')]);
    const executor = new ScriptedModel([
      call('check_repository', {}, 'inner-check'), new AIMessage('Approved inspection evidence.'),
    ]);
    const config = { models: { act: supervisor, answer, subagent: executor }, checkpoint: new MemorySaver() };
    const graph = createOrchestratorGraph(config);
    let boundaryCalls = 0;
    const options = { configurable: { thread_id: 'direct-review', registry: reviewedRegistry, reviewCapabilities: { humanReview: true, sessionAuthorization: false },
      globalReviewPolicy: { mode: 'require_authorization' }, onDelegationComplete: () => { boundaryCalls++; } } };
    const savedPlan = { runId: 'old-run', goal: 'Independent old goal', plan: [
      { id: 'old-task', ...task, status: 'pending' as const },
    ] };
    const updates = await graph.stream({
      ...buildOrchestratorRunInput([new HumanMessage(task.objective)]), runSupervisorState: savedPlan,
    }, { ...options, streamMode: 'updates' });
    const steps: string[] = [];
    for await (const event of updates) steps.push(...Object.keys(event));
    assert.ok(steps.includes('runSupervisor'), 'Entry always hands off through the Supervisor node');
    assert.ok(steps.indexOf('entryAnswer') < steps.indexOf('runSupervisor'));
    const paused = await graph.getState(options);
    const pendingCall = paused.values.messages.at(-1);
    assert.ok(AIMessage.isInstance(pendingCall));
    assert.equal(pendingCall.tool_calls?.[0].name, 'delegate_once');
    assert.deepEqual(paused.values.runDirectDelegation, {
      phase: 'pending', callId: 'direct-review', ...task, briefing: 'Check this repository once.',
    });
    assert.equal(paused.values.runDelegationTarget.item.objective, task.objective);
    assert.notEqual(paused.values.runDelegationTarget.item.id, savedPlan.plan[0].id);
    assert.deepEqual(paused.values.runSupervisorState, savedPlan);
    assert.equal(effects, 0);
    const output = await createOrchestratorGraph(config).invoke(new Command({ resume: { decisions: [{ reviewId: 'tool-review:check_repository:inner-check', selectedOptionId: decision }] } }), options);
    const approved = decision === 'approve';
    assert.equal(effects, approved ? 1 : 0);
    assert.equal(boundaryCalls, approved ? 1 : 0);
    assert.equal(output.runDelegationTarget, null);
    assert.deepEqual(output.runSupervisorState, savedPlan);
    assert.equal(supervisor.modelTurns.length, approved ? 1 : 0);
    assert.equal(answer.modelTurns.length, 1);
    assert.deepEqual(supervisor.bindings.flat(), [], 'The settled turn must not expose execution or plan tools');
    assert.equal(readDelegationDeliveries(output.messages).length, 0, 'Unplanned receipt must not count toward plan acceptance');
    assert.equal(output.messages.filter(message => ToolMessage.isInstance(message) && message.name === 'delegate_once').length, 1);
    if (approved) {
      assert.equal(output.runDirectDelegation, null);
      assert.ok(supervisor.modelTurns[0].some(message => ToolMessage.isInstance(message)
        && message.name === 'delegate_once' && JSON.parse(message.text).delivery?.text === 'Approved inspection evidence.'));
      assert.ok(supervisor.modelTurns[0].every(message => !message.text.includes(savedPlan.goal)), 'Do not project the old plan into this turn');
      const reply = output.messages.at(-1);
      assert.equal(reply?.text, 'Approved inspection complete.');
      assert.equal(getAgentMessageLane(reply!), null);
      assert.equal(getAgentMessageMetadata(reply!).runId, output.runId);
    } else {
      const receipt = output.messages.find(message => ToolMessage.isInstance(message) && message.name === 'delegate_once');
      assert.equal(JSON.parse(receipt!.text).reviewDecision, 'reject');
      assert.notEqual(output.messages.at(-1)?.text, 'Approved inspection complete.');
    }
  });
}

test('direct delegation cannot call a Capability outside the current catalog', async () => {
  const answer = new ScriptedModel([call('delegate_once', { ...task, briefing: 'Check this repository.' }, 'forbidden')]);
  const supervisor = new ScriptedModel([]);
  const executor = new ScriptedModel([]);
  const graph = createOrchestratorGraph({
    models: { act: supervisor, answer, subagent: executor },
  });
  await assert.rejects(graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    configurable: { thread_id: 'direct-forbidden', registry, allowedCapabilityNames: [] },
  }), /Capability is no longer available/);
  assert.equal(answer.modelTurns.length, 1);
  assert.equal(supervisor.modelTurns.length, 0);
  assert.equal(executor.modelTurns.length, 0);
});
