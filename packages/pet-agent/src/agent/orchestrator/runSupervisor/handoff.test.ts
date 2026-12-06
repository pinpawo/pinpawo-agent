import { isDelegationBriefingMessage, materializeDelegation } from '../delegation';
import { readDelegationDeliveries, readCapabilityExecutions, readCapabilityExecutionPairs } from '../executionMessages';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { Command, MemorySaver } from '@langchain/langgraph';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { createOrchestratorGraph } from '../runtime/graph';
import { buildOrchestratorRunInput } from '../state';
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
import { createRunSupervisorAgent } from './agent';
import { workItemId } from './controlContext';
import type { RunSupervisorInput } from './runner';
import { renderCurrentWorkItem } from './workProgress';

class ScriptedModel extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  readonly modelTurns: BaseMessage[][] = [];
  readonly emittedDelegations: NonNullable<AIMessage['tool_calls']> = [];
  private index = 0;
  private readonly responses: AIMessage[];
  private readonly continuations = new Set<AIMessage>();
  constructor(responses: (AIMessage | [AIMessage, AIMessage])[]) {
    super({});
    this.responses = responses.flatMap((step) => {
      if (!Array.isArray(step)) return [step];
      this.continuations.add(step[1]);
      return step;
    });
  }
  _llmType() { return 'handoff-scripted'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    this.modelTurns.push([...messages]);
    const message = this.responses[this.index++];
    if (!message) throw new Error('Unexpected extra model invocation');
    if (!this.continuations.has(message)) this.inputs.push(messages);
    this.emittedDelegations.push(...structuredClone((message.tool_calls ?? []).filter(call => call.name === 'delegate_capability')));
    return { generations: [{ message, text: message.text }] };
  }
}
const task = { capability: 'general', objective: 'Inspect the repository.' };
function call(name: string, args: Record<string, unknown>, id: string) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
}
function entryRoutingRecords(messages: readonly BaseMessage[]) {
  const isRoutingTool = (name?: string) => name === 'plan_request' || name === 'continue' || name === 'delegate_once';
  return messages.filter((message) => ToolMessage.isInstance(message) ? isRoutingTool(message.name)
    : AIMessage.isInstance(message) && message.tool_calls?.some((call) => isRoutingTool(call.name)));
}
function entryResolvedGoal(messages: readonly BaseMessage[], runId: string) {
  const context = messages.find(message => message.id === `supervisor-context:${runId}`);
  const goal = context?.text.match(/<run_user_request\b[^>]*\bsource="entry_answer"[^>]*>\s*<request>\s*<!\[CDATA\[([\s\S]*?)\]\]>/)?.[1];
  assert.ok(goal, 'Supervisor receives an Entry Answer goal frame');
  return goal.trim();
}
function progressMessages(messages: readonly BaseMessage[]) {
  return messages.filter(message => message.id?.startsWith('supervisor-progress:'));
}
function assertBoundaryProgress(messages: readonly BaseMessage[], runId: string, iteration: number) {
  const progress = progressMessages(messages);
  assert.equal(progress.length, 1);
  const [message] = progress;
  assert.ok(HumanMessage.isInstance(message));
  assert.equal(message.id, `supervisor-progress:${runId}:boundary:${runId}:${iteration}`);
  assert.ok(message.text.includes(task.capability));
  assert.ok(message.text.includes(task.objective));
  return message;
}
function assertFirstExecutionEvidence(messages: readonly BaseMessage[], history: BaseMessage[]) {
  const [execution] = readCapabilityExecutions(history);
  const calls = messages.flatMap(message => AIMessage.isInstance(message) ? message.tool_calls ?? [] : []);
  assert.deepEqual(calls.filter(call => call.id === execution.call.id), [execution.call]);
  const receipts = messages.filter(message => ToolMessage.isInstance(message) && message.tool_call_id === execution.call.id);
  assert.equal(receipts.length, 1);
  assert.deepEqual(JSON.parse(receipts[0].text), execution.result);
  const text = execution.result.delivery?.text;
  assert.ok(text);
  assert.equal(messages.filter(message => message.text.includes(text)).length, 1);
}
const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
  name: 'general', description: 'Inspect repositories.', uses: [],
  instructions: defineInstructionDocument({ content: 'Inspect the repository and report evidence.' }),
}] });
function setup(checkpointer = new MemorySaver(), delegationArgs: { briefing?: string } = {}) {
  const supervisor = new ScriptedModel([
    [call('submit_work', { source: 'plan', tasks: [task] }, 'plan-call'),
      call('delegate_capability', delegationArgs, 'plan-call:execute')],
    [call('review_current', { completed: true, reason: 'Inspected.' }, 'review-call'),
      new AIMessage('Inspection complete.')],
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
  assert.deepEqual(progressMessages(supervisor.inputs[0]), []);
  const boundary = supervisor.inputs[1];
  const progress = assertBoundaryProgress(boundary, output.runId, 1);
  assert.equal(boundary.at(-1), progress);
  assert.deepEqual(progressMessages(supervisor.modelTurns[3]), []);
  assert.deepEqual(readCapabilityExecutions(output.messages).map(record => record.call), supervisor.emittedDelegations);
  assertFirstExecutionEvidence(boundary, output.messages);
  const isProgress = (message: BaseMessage) => message.id === progress.id || message.text === progress.text;
  assert.equal(output.messages.some(isProgress), false);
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
    const messages = entry.checkpoint.channel_values.messages as BaseMessage[] | undefined;
    if (!entry.config.configurable?.checkpoint_ns) assert.equal(messages?.some(isProgress) ?? false, false);
    if (!entry.config.configurable?.checkpoint_ns?.startsWith('capability:')) continue;
    childOutputSaved ||= messages?.some(message => AIMessage.isInstance(message) && message.text === 'Repository inspection evidence.') ?? false;
  }
  assert.equal(childOutputSaved, true, 'native child namespace owns the execution transcript');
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

test('Entry answers from a parked Plan, performs a separate lookup, and resumes the same pending item', async () => {
  const goal = 'Inspect the repository and verify its package configuration.';
  const remaining = { capability: 'general', objective: 'Verify the package configuration.' };
  const inspectionEvidence = 'The repository uses npm workspaces.';
  const historyQuestion = 'Which workspace layout did the repository inspection find?';
  const onceRequest = 'Look up the documented local test command in the README.';
  const onceObjective = 'Find the documented local test command.';
  const independent = { capability: 'general', objective: 'Read the local test command in the README.' };
  const briefing = 'Use the README as evidence and report the exact command.';
  const onceReply = 'The README documents npm test.';
  const entry = new ScriptedModel([
    call('plan_request', { goal }, 'start-plan'),
    new AIMessage(inspectionEvidence),
    call('delegate_once', { objective: onceObjective }, 'entry-once'),
    call('continue', {}, 'continue-plan'),
    call('continue', {}, 'resume-package-verification'),
  ]);
  const supervisor = new ScriptedModel([
    [call('submit_work', { source: 'plan', tasks: [task, remaining] }, 'submit-old-plan'),
      call('delegate_capability', {}, 'inspect-old-plan')],
    [call('review_current', { completed: true, reason: 'The inspection is complete.' }, 'accept-inspection'),
      new AIMessage('The repository is inspected. Package verification remains.')],
    [call('submit_work', { source: 'independent', ...independent }, 'submit-once'),
      call('delegate_capability', { briefing }, 'execute-once')],
    new AIMessage(onceReply),
    call('delegate_capability', {}, 'execute-remaining-plan'),
    [call('review_current', { completed: true, reason: 'The package configuration is verified.' }, 'accept-package'),
      new AIMessage('The original plan is complete.')],
    call('delegate_capability', {}, 'verify-package-against-original-plan'),
    [call('review_current', { completed: true, reason: 'The package configuration is verified.' }, 'accept-package-verification'),
      new AIMessage('The original plan is complete.')],
  ]);
  const executor = new ScriptedModel([
    new AIMessage(inspectionEvidence),
    new AIMessage('The README lists npm test.'),
    new AIMessage('Package configuration verified.'),
    new AIMessage('Package configuration verified.'),
  ]);
  const runner = createRunSupervisorAgent({ model: supervisor });
  const decisions: RunSupervisorInput[] = [];
  const graph = createOrchestratorGraph({
    models: { act: supervisor, answer: entry, subagent: executor },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: { invoke(input, config) {
      decisions.push(input);
      return runner.invoke(input, config);
    } },
  });
  const options = { configurable: { thread_id: 'entry-once-parked-plan', registry } };
  const original = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(goal)]), options);
  const parked = structuredClone(original.runSupervisorState);
  assert.deepEqual(parked.plan.map(item => item.status), ['completed', 'pending']);
  const historyReply = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(historyQuestion)]), options);
  const priorReceipt = entry.modelTurns[1].find(message => ToolMessage.isInstance(message) && message.tool_call_id === 'inspect-old-plan');
  assert.ok(ToolMessage.isInstance(priorReceipt));
  assert.equal(JSON.parse(priorReceipt.text).delivery.text, inspectionEvidence);
  assert.equal(historyReply.messages.at(-1)?.text, inspectionEvidence);
  assert.deepEqual(historyReply.runSupervisorState, parked);
  assert.equal(historyReply.runIterationCount, 0);
  assert.equal(decisions.length, 2);
  assert.equal(executor.inputs.length, 1);

  await graph.invoke(buildOrchestratorRunInput([new HumanMessage(onceRequest)]), {
    ...options, interruptBefore: ['capability'],
  });
  const paused = (await graph.getState(options)).values;
  const onceItemId = workItemId(paused.runId, 'submit-once');
  assert.deepEqual(paused.runSupervisorState, parked);
  assert.equal(executor.inputs.length, 1);
  const dispatch = paused.messages.at(-1);
  assert.ok(AIMessage.isInstance(dispatch));
  assert.deepEqual(dispatch.tool_calls, call('delegate_capability', { briefing }, 'execute-once').tool_calls);
  assert.deepEqual(paused.runPendingDelegation, {
    runId: paused.runId, taskId: paused.taskId, toolCallId: 'execute-once',
    item: { id: onceItemId, ...independent },
    briefing, goal: onceObjective, origin: { source: 'independent' },
  });

  const once = await graph.invoke(null, options);
  assert.deepEqual(once.runSupervisorState, parked);
  assert.equal(once.runPendingDelegation, null);
  assert.equal(once.runIterationCount, 1);
  assert.equal(once.messages.at(-1)?.text, onceReply);
  const routing = entryRoutingRecords(once.messages).filter(message => getAgentMessageMetadata(message).runId === once.runId);
  const [routeCall, routeReceipt] = routing;
  assert.equal(routing.length, 2);
  assert.ok(AIMessage.isInstance(routeCall) && ToolMessage.isInstance(routeReceipt));
  assert.deepEqual(routeCall.tool_calls, call('delegate_once', { objective: onceObjective }, 'entry-once').tool_calls);
  assert.equal(routeReceipt.tool_call_id, 'entry-once');
  assert.ok(routing.every(message => getAgentMessageLane(message) === ENTRY_ROUTING_LANE));
  assert.deepEqual(entryRoutingRecords(supervisor.inputs[2]), []);
  assert.deepEqual(entryRoutingRecords(executor.inputs[1]), []);
  assert.equal(entryResolvedGoal(supervisor.inputs[2], once.runId), onceObjective);
  for (const messages of [supervisor.inputs[2], executor.inputs[1]]) {
    assert.ok(messages.some(message => HumanMessage.isInstance(message) && message.text === onceRequest));
  }
  assert.deepEqual(progressMessages(supervisor.inputs[2]), []);
  assert.equal(executor.inputs[1].find(isDelegationBriefingMessage)?.text,
    materializeDelegation({ userRequest: onceObjective, task: independent.objective, briefing }).text);
  const onceExecutions = readCapabilityExecutions(once.messages).filter(({ metadata }) => metadata.runId === once.runId);
  assert.deepEqual(onceExecutions.map(({ call, execution, source, result }) => ({
    callId: call.id, workItemId: execution.workItemId, source, delivery: result.delivery?.text,
  })), [{ callId: 'execute-once', workItemId: onceItemId,
    source: 'independent', delivery: 'The README lists npm test.' }]);
  assertFirstExecutionEvidence(supervisor.inputs[3], once.messages.filter(message => getAgentMessageMetadata(message).runId === once.runId));

  assert.deepEqual(decisions.map(({ mode, work }) => [mode, work]), [
    ['entry', 'plan'], ['boundary', 'plan'], ['entry', 'once'], ['boundary', 'once'],
  ]);
  const checkpointId = (await graph.getState(options)).config.configurable?.checkpoint_id;
  assert.ok(checkpointId);
  for (const [message, callId] of [
    ['Continue the original plan.', 'execute-remaining-plan'],
    ['You looked through the repository. Can you check the package settings we left for later?', 'verify-package-against-original-plan'],
  ]) {
    const turn: number = decisions.length;
    const continued = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(message)]), {
      configurable: { ...options.configurable, checkpoint_id: checkpointId },
    });
    assert.deepEqual(decisions.slice(turn).map(({ mode, work }) => [mode, work]), [['boundary', 'plan'], ['boundary', 'plan']]);
    assert.deepEqual(decisions[turn].state, { ...parked, runId: continued.runId });
    assert.deepEqual(readCapabilityExecutions(continued.messages).filter(({ metadata }) => metadata.runId === continued.runId)
      .map(({ call, execution, source }) => [call.id, execution.workItemId, source]),
    [[callId, parked.plan[1].id, 'plan']]);
    assert.deepEqual(continued.runSupervisorState, { ...parked, runId: continued.runId,
      plan: [parked.plan[0], { ...parked.plan[1], status: 'completed' }] });
    assert.equal(continued.messages.at(-1)?.text, 'The original plan is complete.');
  }
});

test('Once retries the returned item after an incomplete review and stops after acceptance', async () => {
  const independent = { capability: 'general', objective: 'Verify the version and report its source.' };
  const parked = { runId: 'earlier-run', goal: 'Publish the release.', adjustedGoal: 'Publish the signed release.', plan: [
    { id: 'built', capability: 'general', objective: 'Build the release.', status: 'completed' as const },
    { id: 'upload', capability: 'general', objective: 'Upload the release.', status: 'pending' as const },
  ] };
  const retry = 'Retain the version and provide the missing source path.';
  const supervisor = new ScriptedModel([
    call('submit_work', { source: 'independent', ...independent }, 'prepare-version'),
    call('delegate_capability', {}, 'check-version'),
    call('delegate_capability', {}, 'retry-before-review'),
    call('review_current', { completed: false, reason: 'The first result omitted the source path.' }, 'missing-source'),
    call('delegate_capability', { briefing: retry }, 'supply-source'),
    call('review_current', { completed: true, reason: 'The version and its source are both verified.' }, 'accept-version'),
    call('review_current', { completed: false, reason: 'Look for a second source.' }, 'reopen-accepted-version'),
    call('delegate_capability', {}, 'repeat-accepted-version'),
    new AIMessage('Version 2 is documented in VERSION.txt.'),
  ]);
  const executor = new ScriptedModel([new AIMessage('Version 2.'), new AIMessage('Version 2 is documented in VERSION.txt.')]);
  const entry = new ScriptedModel([call('delegate_once', { objective: independent.objective }, 'entry-once')]);
  const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor }, checkpoint: new MemorySaver() });
  const result = await graph.invoke({ ...buildOrchestratorRunInput([new HumanMessage(independent.objective)]), runSupervisorState: parked },
    { configurable: { thread_id: 'once-review-retry', registry } });

  const itemId = workItemId(result.runId, 'prepare-version');
  const executions = readCapabilityExecutions(result.messages);
  assert.deepEqual(executions.map(({ call, execution, source, result }) =>
    [call.id, execution.workItemId, source, execution.briefing, result.delivery?.text]), [
    ['check-version', itemId, 'independent', '', 'Version 2.'],
    ['supply-source', itemId, 'independent', retry, 'Version 2 is documented in VERSION.txt.'],
  ]);
  assert.notEqual(executions[0].execution.delegationId, executions[1].execution.delegationId);
  const receipts = result.messages.filter(ToolMessage.isInstance);
  assert.deepEqual(receipts.filter(message => message.name === 'submit_work').map(message => message.tool_call_id), ['prepare-version']);
  assert.deepEqual(receipts.filter(message => message.name === 'review_current' && message.status !== 'error').map(message => {
    const { item, completed } = JSON.parse(message.text);
    return [message.tool_call_id, item, completed];
  }), [['missing-source', { id: itemId, ...independent }, false], ['accept-version', { id: itemId, ...independent }, true]]);
  for (const id of ['retry-before-review', 'reopen-accepted-version', 'repeat-accepted-version']) {
    assert.equal(receipts.find(message => message.tool_call_id === id)?.status, 'error');
  }
  assert.equal(executor.modelTurns.length, 2);
  assert.equal(result.runIterationCount, 2);
  assert.deepEqual(result.runSupervisorState, parked);
});

test('reviewing independent work started from a Plan leaves its delivered Plan item pending', async () => {
  const independent = { capability: task.capability, objective: 'Check the version separately.' };
  const entry = new ScriptedModel([call('plan_request', { goal: task.objective }, 'entry-plan')]);
  const supervisor = new ScriptedModel([
    call('submit_work', { source: 'plan', tasks: [task] }, 'plan-inspection'),
    call('delegate_capability', {}, 'inspect'),
    call('submit_work', { source: 'independent', ...independent }, 'submit-version'),
    call('delegate_capability', {}, 'check-version'),
    call('review_current', { completed: true, reason: 'Version 2 was verified.' }, 'accept-independent'),
    new AIMessage('Version 2 is verified. The original inspection awaits review.'),
  ]);
  const executor = new ScriptedModel([new AIMessage('Repository inspected.'), new AIMessage('Version 2 verified.')]);
  const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor }, checkpoint: new MemorySaver() });
  const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]),
    { configurable: { thread_id: 'review-independent-from-plan', registry } });

  const planItemId = workItemId(result.runId, 'plan-inspection');
  const independentId = workItemId(result.runId, 'submit-version');
  assert.deepEqual(readCapabilityExecutions(result.messages).map(({ execution, source, result }) =>
    [execution.workItemId, source, result.delivery?.text]), [
    [planItemId, 'plan', 'Repository inspected.'], [independentId, 'independent', 'Version 2 verified.'],
  ]);
  const review = result.messages.find(message => ToolMessage.isInstance(message) && message.tool_call_id === 'accept-independent');
  assert.ok(ToolMessage.isInstance(review));
  assert.deepEqual(JSON.parse(review.text), {
    item: { id: independentId, ...independent }, completed: true, reason: 'Version 2 was verified.',
  });
  assert.deepEqual(result.runSupervisorState.plan, [{ id: planItemId, ...task, status: 'pending' }]);
});

test('unfinished task resumes in a new run from Root evidence, not the old Supervisor transcript', async () => {
  const { config } = setup();
  const firstSupervisor = new ScriptedModel([
    [call('submit_work', { source: 'plan', tasks: [task] }, 'plan-question'),
      call('delegate_capability', {}, 'plan-question:execute')],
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
  const progress = assertBoundaryProgress(messages, second.runId, 0);
  assertFirstExecutionEvidence(messages, first.messages);
  assert.ok(messages.some((message) => HumanMessage.isInstance(message) && message.text === 'Check compatibility next.'));
  assert.equal(entryResolvedGoal(messages, second.runId), first.runSupervisorState.goal,
    'continue adopts the earlier goal rather than relabeling the latest human utterance');
  assert.deepEqual(entryRoutingRecords(messages), [], 'Supervisor sees neither previous plan_request nor current continue');
  assert.equal(second.messages.some(message => message.id === progress.id || message.text === progress.text), false);
  assert.equal(second.messages.at(-1)?.text, 'I have the earlier evidence and your new guidance.');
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
  const adjustedGoal = 'Check the repository against the compatibility requirements.';
  const supplement = 'The deployment target uses Node 24. Verify compatibility with that version.';
  const firstSupervisor = new ScriptedModel([
    call('submit_work', { source: 'plan', tasks: [task] }, 'plan-first'),
    [call('adjust_plan', { tasks: [task],
      currentTask: 'keep', reason: 'Narrow the inspection.', adjustedGoal,
    }, 'refine-goal'),
      call('delegate_capability', {}, 'plan-first:execute')],
    new AIMessage('Verification remains; waiting for your input.'),
  ]);
  const options = { configurable: { thread_id: 'continue-fresh-executor', registry } };
  const first = await createOrchestratorGraph({ ...config, models: { ...config.models, act: firstSupervisor } })
    .invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  const details = call('capability_details', { names: [task.capability] }, 'continue-details');
  const nextSupervisor = new ScriptedModel([
    [details, call('delegate_capability', {}, 'retry-next-run:execute')],
    [call('review_current', { completed: true, reason: 'Verification passed.' }, 'accept-next-run'),
      new AIMessage('Done.')],
  ]);
  const executor = new ScriptedModel([new AIMessage('Fresh verification passed.')]);
  const second = await createOrchestratorGraph({ ...config, models: {
    act: nextSupervisor, subagent: executor, answer: new ScriptedModel([call('continue', {}, 'entry-continue')]),
  } }).invoke(buildOrchestratorRunInput([new HumanMessage(supplement)]), options);
  const [resumed, afterDetails] = nextSupervisor.modelTurns;
  assert.equal(resumed.some(message => ToolMessage.isInstance(message)
    && ['submit_work', 'adjust_plan', 'review_current'].includes(message.name ?? '')), false);
  const initialProgress = assertBoundaryProgress(resumed, second.runId, 0);
  const currentItem = assertBoundaryProgress(afterDetails, second.runId, 0);
  assert.equal(currentItem.text, renderCurrentWorkItem(task));
  assert.notEqual(currentItem.text, initialProgress.text);
  const itemId = first.runSupervisorState.plan[0].id;
  for (const request of [resumed, afterDetails]) {
    assert.equal(request.some(message => HumanMessage.isInstance(message) && message.text.includes(itemId)), false);
  }
  const index = afterDetails.findIndex(message => AIMessage.isInstance(message)
    && message.tool_calls?.some(call => call.id === 'continue-details'));
  assert.ok(index >= 0);
  assert.deepEqual((afterDetails[index] as AIMessage).tool_calls, details.tool_calls);
  const receipt = afterDetails[index + 1];
  assert.ok(ToolMessage.isInstance(receipt));
  assert.equal(receipt.tool_call_id, 'continue-details');
  assert.notEqual(receipt.status, 'error');
  assert.deepEqual(progressMessages(nextSupervisor.modelTurns.at(-1)!), []);
  assert.equal(second.messages.some(message => message.id === currentItem.id
    || message.text === currentItem.text || message.text === initialProgress.text), false);
  assert.deepEqual(nextSupervisor.emittedDelegations, call('delegate_capability', {}, 'retry-next-run:execute').tool_calls);
  const settled = readCapabilityExecutionPairs(second.messages).at(-1);
  assert.deepEqual(settled?.call, nextSupervisor.emittedDelegations[0]);
  assert.ok(settled?.record.kind === 'executed');
  assert.equal(settled.record.goal, adjustedGoal);
  assert.equal(settled.record.execution.workItemId, first.runSupervisorState.plan[0].id);
  assert.equal(settled.record.execution.briefing, '');
  const before = readDelegationDeliveries(first.messages)[0].scope;
  const after = readDelegationDeliveries(second.messages).at(-1)!.scope;
  assert.notEqual(after.runId, before.runId);
  assert.notEqual(after.delegationId, before.delegationId);
  assert.equal(second.runSupervisorState.plan[0].id, first.runSupervisorState.plan[0].id);
  assert.equal(second.runSupervisorState.plan[0].status, 'completed');
  assert.equal(executor.inputs.length, 1);
  // The delegation inherits the adopted Plan's calibrated goal.
  const briefing = executor.inputs[0].find(isDelegationBriefingMessage);
  assert.ok(briefing);
  const goalContext = briefing.text.slice(briefing.text.indexOf('<run_user_request'), briefing.text.indexOf('</run_user_request>'));
  assert.ok(goalContext.includes(adjustedGoal));
  assert.equal(goalContext.includes(supplement), false);
  assert.ok(executor.inputs[0].some(message => HumanMessage.isInstance(message) && message.text === supplement));
  assert.ok(executor.inputs[0].some(message => ToolMessage.isInstance(message) && message.tool_call_id === 'plan-first:execute'
    && JSON.parse(message.text).delivery.text === 'Repository inspection evidence.'));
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

for (const source of ['plan', 'independent'] as const) test(`Capability interrupt resumes the same pending ${source} tool call through a rebuilt graph`, async () => {
  const briefing = 'Check the relevant source without changing the worktree.';
  const { config, supervisor: planSupervisor } = setup(new MemorySaver(), { briefing });
  const independentWork = source === 'independent';
  const supervisor = independentWork ? new ScriptedModel([
    [call('submit_work', { source: 'independent', ...task }, 'once-approved-work'),
      call('delegate_capability', { briefing }, 'execute-approved-once')],
    new AIMessage('Inspection complete.'),
  ]) : planSupervisor;
  const entry = independentWork ? new ScriptedModel([call('delegate_once', { objective: task.objective }, 'entry-approved-once')])
    : config.models.answer;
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
  const graphConfig = { ...config, models: { act: supervisor, answer: entry, subagent: executor } };
  const graph = createOrchestratorGraph(graphConfig);
  const options = { configurable: { thread_id: 'review-handoff', registry: reviewedRegistry, reviewCapabilities: { humanReview: true, sessionAuthorization: false },
    globalReviewPolicy: { mode: 'require_authorization' } } };
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  const paused = await graph.getState(options);
  const dispatched = readCapabilityCall(paused.values);
  const [rawCall] = supervisor.emittedDelegations;
  const itemId = independentWork ? workItemId(paused.values.runId, 'once-approved-work') : paused.values.runSupervisorState.plan[0].id;
  assert.equal(dispatched.id, rawCall.id);
  assert.deepEqual(rawCall.args, { briefing });
  assert.deepEqual(paused.values.runPendingDelegation, {
    runId: paused.values.runId, taskId: paused.values.taskId, toolCallId: rawCall.id,
    item: { id: itemId, ...task }, briefing,
    goal: task.objective, origin: { source },
  });
  assert.equal(effects, 0);
  assert.equal(supervisor.inputs.length, 1);
  const rebuilt = createOrchestratorGraph(graphConfig);
  const output = await rebuilt.invoke(new Command({ resume: { decisions: [{ reviewId: 'tool-review:check_repository:inner-check', selectedOptionId: 'approve' }] } }), options);
  assert.equal(effects, 1);
  assert.equal(supervisor.inputs.length, 2);
  const workerBriefing = materializeDelegation({ userRequest: task.objective, task: task.objective, briefing }).text;
  assert.deepEqual(executor.inputs.map(messages => messages.find(isDelegationBriefingMessage)?.text), [workerBriefing, workerBriefing]);
  assert.equal(output.runPendingDelegation, null);
  assert.deepEqual(readCapabilityExecutions(output.messages).map(pair => [pair.call, pair.execution.briefing, pair.source, pair.execution.workItemId]),
    [[rawCall, briefing, source, itemId]]);
  assert.equal(readDelegationDeliveries(output.messages).length, 1);
  assert.equal(supervisor.inputs[1].filter((message) => ToolMessage.isInstance(message)
    && message.name === 'delegate_capability').length, 1);
  assert.equal(entry.inputs.length, 1);
  await rebuilt.invoke(null, options);
  assert.equal(effects, 1);
});

test('retrying an incomplete Plan item restores its private Worker tool exchange only to that item', async () => {
  const goal = 'Patch the defect, run its regression test and inspect the release notes.';
  const patch = { capability: 'general', objective: 'Patch the defect and run its regression test.' };
  const followUp = { capability: 'general', objective: 'Inspect the release notes.' };
  const partial = 'The patch is in place. The regression test still needs to run.';
  const unverified = 'The test dependency was installed. The regression test still needs to run.';
  const complete = 'The regression test passed with the patch applied.';
  const retryBriefing = 'Keep the existing patch and run the regression test.';
  const privateResult = 'Patch location: private-hunk-c18.';
  let toolRuns = 0;
  const inspect = tool(() => {
    toolRuns++;
    return privateResult;
  }, { name: 'inspect_patch', description: 'Inspect a patch hunk.', schema: z.object({ file: z.string() }) });
  const patchRegistry = compileAgentRegistry({
    toolkits: [{ name: 'patches', description: 'Patch inspection.', tools: [{ tool: inspect }] }],
    capabilities: [{ name: 'general', description: 'Inspect repositories.', uses: ['patches'],
      instructions: defineInstructionDocument({ content: 'Inspect the repository and report evidence.' }) }],
  });
  const supervisor = new ScriptedModel([
    [call('submit_work', { source: 'plan', tasks: [patch, followUp] }, 'plan'),
      call('delegate_capability', {}, 'attempt-1')],
    [call('review_current', { completed: false, reason: 'The regression test is outstanding.' }, 'review-incomplete'),
      call('delegate_capability', { briefing: retryBriefing }, 'attempt-2')],
    call('delegate_capability', {}, 'attempt-3'),
    [call('review_current', { completed: true, reason: 'The patch passed the regression test.' }, 'review-complete'),
      call('delegate_capability', {}, 'follow-up')],
    [call('review_current', { completed: true, reason: 'The release notes were checked.' }, 'accept-follow-up'),
      new AIMessage('Done.')],
  ]);
  const inspectCall = call('inspect_patch', { file: 'parser.ts' }, 'inspect-hunk');
  const executor = new ScriptedModel([inspectCall, new AIMessage(partial), new AIMessage(unverified),
    new AIMessage(complete), new AIMessage('Release notes checked.')]);
  const entry = new ScriptedModel([call('plan_request', { goal }, 'entry-patch')]);
  const config = { models: { answer: entry, act: supervisor, subagent: executor }, checkpoint: new MemorySaver() };
  const options = { configurable: { thread_id: 'multiple-attempts', registry: patchRegistry } };
  await createOrchestratorGraph(config).invoke(buildOrchestratorRunInput([new HumanMessage(goal)]),
    { ...options, interruptAfter: ['delegationBoundary'] });
  const output = await createOrchestratorGraph(config).invoke(null, options);
  const actions = output.messages.flatMap(message => AIMessage.isInstance(message) ? message.tool_calls ?? [] : [])
    .filter(call => ['submit_work', 'delegate_capability', 'review_current', 'adjust_plan'].includes(call.name));
  assert.deepEqual(actions.map(call => call.id), ['plan', 'attempt-1', 'review-incomplete', 'attempt-2', 'attempt-3',
    'review-complete', 'follow-up', 'accept-follow-up']);
  const [item, next] = output.runSupervisorState.plan;
  assert.notEqual(item.id, next.id);
  const review = supervisor.modelTurns[3].find(message => ToolMessage.isInstance(message) && message.tool_call_id === 'review-incomplete');
  assert.ok(ToolMessage.isInstance(review));
  assert.deepEqual(JSON.parse(review.text).plan.plan, [{ ...patch, id: item.id, status: 'pending' },
    { ...followUp, id: next.id, status: 'pending' }]);
  assert.deepEqual(output.runSupervisorState.plan.map(item => item.status), ['completed', 'completed']);
  const executions = readCapabilityExecutions(output.messages);
  assert.deepEqual(executions.map(({ call, execution, result }) => [call.id, execution.workItemId, execution.briefing, result.delivery?.text]),
    [['attempt-1', item.id, '', partial], ['attempt-2', item.id, retryBriefing, unverified], ['attempt-3', item.id, '', complete],
      ['follow-up', next.id, '', 'Release notes checked.']]);
  assert.equal(new Set(executions.map(({ execution }) => execution.delegationId)).size, 4);
  assert.equal(executor.inputs.length, 5);
  assert.deepEqual(executor.inputs.map(messages => messages.find(isDelegationBriefingMessage)?.text), [
    materializeDelegation({ userRequest: goal, task: patch.objective, briefing: '' }).text,
    materializeDelegation({ userRequest: goal, task: patch.objective, briefing: '' }).text,
    materializeDelegation({ userRequest: goal, task: patch.objective, briefing: retryBriefing }).text,
    materializeDelegation({ userRequest: goal, task: patch.objective, briefing: '' }).text,
    materializeDelegation({ userRequest: goal, task: followUp.objective, briefing: '' }).text,
  ]);
  for (const retry of [executor.inputs[2], executor.inputs[3]]) {
    assert.deepEqual(retry.flatMap(message => AIMessage.isInstance(message)
      ? message.tool_calls?.filter(call => call.id === 'inspect-hunk') ?? [] : []), inspectCall.tool_calls);
    const privateReceipts = retry.filter((message): message is ToolMessage =>
      ToolMessage.isInstance(message) && message.tool_call_id === 'inspect-hunk');
    assert.deepEqual(privateReceipts.map(result => [result.name, result.text]), [['inspect_patch', privateResult]]);
    assert.ok(retry.some(message => ToolMessage.isInstance(message) && message.tool_call_id === 'attempt-1'
      && JSON.parse(message.text).delivery?.text === partial));
  }
  assert.equal(toolRuns, 1);
  for (const messages of [executor.inputs[4], ...supervisor.modelTurns, output.messages]) {
    assert.equal(messages.some(message => message.text.includes(privateResult)
      || (ToolMessage.isInstance(message) && message.tool_call_id === 'inspect-hunk')
      || (AIMessage.isInstance(message) && message.tool_calls?.some(call => call.id === 'inspect-hunk'))), false);
  }
});

test('missing delivery checkpoints an error result, leaves the plan untouched and lets Supervisor retry', async () => {
  const { config } = setup();
  const supervisor = new ScriptedModel([
    [call('submit_work', { source: 'plan', tasks: [task] }, 'plan-missing'),
      call('delegate_capability', {}, 'plan-missing:execute')],
    [call('review_current', { completed: false, reason: 'Produce the missing inspection report.' }, 'retry-missing'),
      call('delegate_capability', {}, 'retry-missing:execute')],
    [call('review_current', { completed: true, reason: 'New report verified.' }, 'accept-retry'),
      new AIMessage('Done.')],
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
  assert.equal(failed.values.runPendingDelegation, null);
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

test('a terminal Capability failure clears the private handoff without a result', async () => {
  const { config } = setup();
  const graph = createOrchestratorGraph({ ...config, models: { ...config.models, subagent: new ScriptedModel([]) } });
  const options = { configurable: { thread_id: 'capability-terminal-cleanup', registry } };
  await assert.rejects(graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options),
    /Unexpected extra model invocation/);
  const failed = await graph.getState(options);
  assert.equal(failed.values.runTerminalError?.node, 'capability');
  assert.equal(failed.values.runPendingDelegation, null);
  assert.deepEqual(readCapabilityExecutions(failed.values.messages), []);
});

test('Supervisor restarts from the resolved goal and selects only history without an Entry routing label', async () => {
  const { config, executor } = setup();
  const supervisor = new ScriptedModel([
    // This provider reuses the current Entry ID. Hiding it from the model
    // must not free it for use by a new Supervisor call in canonical history.
    [call('submit_work', { source: 'plan', tasks: [task] }, 'entry-call'),
      call('delegate_capability', {}, 'entry-call:execute')],
    [call('review_current', { completed: true, reason: 'Inspected.' }, 'review-call'),
      new AIMessage('Inspection complete.')],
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
  assert.deepEqual(progressMessages(supervisor.inputs[0]), []);
  const planCall = supervisor.modelTurns[1].flatMap(message => AIMessage.isInstance(message) ? message.tool_calls ?? [] : [])
    .find(call => call.name === 'submit_work');
  assert.ok(planCall?.id);
  assert.notEqual(planCall.id, confirmation.tool_call_id);
  assert.ok(supervisor.modelTurns[1].some(message => ToolMessage.isInstance(message) && message.name === 'submit_work'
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

test('Entry continue can revise the adopted plan and accept its earlier evidence', async () => {
  const { graph, config } = setup();
  const options = { configurable: { thread_id: 'entry-continue-saved-plan', registry } };
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), { ...options, interruptAfter: ['capability'] });
  const saved = await graph.getState(options);
  const executor = new ScriptedModel([]);
  const entry = new ScriptedModel([call('continue', {}, 'entry-continue')]);
  const revisedTask = { ...task, objective: 'Verify the repository configuration from the inspection.' };
  const adjustedGoal = 'Verify the repository configuration.';
  const supervisor = new ScriptedModel([
    call('adjust_plan', { tasks: [revisedTask],
      currentTask: 'keep', reason: 'Narrow the inspection to configuration.', adjustedGoal,
    }, 'revise-saved-plan'),
    [call('review_current', { completed: true, reason: 'Previous evidence verified.' }, 'accept-old-evidence'),
      new AIMessage('Done.')],
  ]);
  const output = await createOrchestratorGraph({ ...config, models: { act: supervisor, answer: entry, subagent: executor } })
    .invoke(buildOrchestratorRunInput([new HumanMessage('Continue.')]), options);
  assert.equal(entry.inputs.length, 1);
  assert.equal(executor.inputs.length, 0);
  const id = saved.values.runSupervisorState.plan[0].id;
  assert.deepEqual(output.runSupervisorState, {
    runId: output.runId, goal: saved.values.runSupervisorState.goal, adjustedGoal,
    plan: [{ ...revisedTask, id, status: 'completed' }],
  });
  const revised = output.messages.find(message => ToolMessage.isInstance(message) && message.tool_call_id === 'revise-saved-plan');
  assert.ok(ToolMessage.isInstance(revised));
  assert.notEqual(revised.status, 'error');
  assert.deepEqual(JSON.parse(revised.text), { plan: {
    ...output.runSupervisorState, plan: [{ ...revisedTask, id, status: 'pending' }],
  } });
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


test('accepting the first delivery delegates the original second Plan item once without adjustment', async () => {
  const { config } = setup();
  const compatibility = { ...task, objective: 'Verify compatibility.' };
  const submit = call('submit_work', { source: 'plan', tasks: [task, compatibility] }, 'two-tasks');
  const acceptFirst = call('review_current', { completed: true, reason: 'Inspection verified.' }, 'accept-first');
  const supervisor = new ScriptedModel([
    [submit, call('delegate_capability', {}, 'two-tasks:execute')],
    [acceptFirst, call('delegate_capability', {}, 'accept-first:execute')],
    [call('review_current', { completed: true, reason: 'Compatibility verified.' }, 'accept-second'),
      new AIMessage('Done.')],
  ]);
  const executor = new ScriptedModel([new AIMessage('Inspection evidence.'), new AIMessage('Compatibility evidence.')]);
  const graph = createOrchestratorGraph({ ...config, models: { ...config.models, act: supervisor, subagent: executor } });
  const options = { configurable: { thread_id: 'task-owned-delegations', registry } };
  const output = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  const executions = readCapabilityExecutions(output.messages);
  const [first, second] = output.runSupervisorState.plan;
  const decisions = output.messages.filter(AIMessage.isInstance).flatMap(message => message.tool_calls ?? [])
    .filter(call => ['submit_work', 'adjust_plan', 'review_current', 'delegate_capability'].includes(call.name));
  assert.deepEqual(decisions.map(call => [call.name, call.id]), [
    ['submit_work', 'two-tasks'], ['delegate_capability', 'two-tasks:execute'],
    ['review_current', 'accept-first'], ['delegate_capability', 'accept-first:execute'], ['review_current', 'accept-second'],
  ]);
  assert.equal(executor.inputs.length, 2);
  const [,, afterFirstReturn, beforeSecondDelegation] = supervisor.modelTurns;
  assertBoundaryProgress(afterFirstReturn, output.runId, 1);
  assertFirstExecutionEvidence(afterFirstReturn, output.messages);
  assert.deepEqual(progressMessages(beforeSecondDelegation), []);
  assertFirstExecutionEvidence(beforeSecondDelegation, output.messages);
  for (const [messages, decision, firstStatus] of [
    [afterFirstReturn, submit, 'pending'],
    [beforeSecondDelegation, acceptFirst, 'completed'],
  ] as const) {
    const [expected] = decision.tool_calls!;
    const calls = messages.flatMap(message => AIMessage.isInstance(message) ? message.tool_calls ?? [] : [])
      .filter(call => call.id === expected.id);
    assert.deepEqual(calls, [expected]);
    const receipts = messages.filter((message): message is ToolMessage =>
      ToolMessage.isInstance(message) && message.tool_call_id === expected.id);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].name, expected.name);
    assert.deepEqual(JSON.parse(receipts[0].text), { plan: {
      ...output.runSupervisorState, plan: [{ ...first, status: firstStatus }, { ...second, status: 'pending' }],
    } });
  }
  assert.deepEqual(executions.map(({ execution }) => execution.workItemId), [first.id, second.id]);
  assert.equal(new Set(executions.map(({ execution }) => execution.delegationId)).size, 2);
  assert.deepEqual(supervisor.emittedDelegations.map(call => call.args), [{}, {}]);
  assert.deepEqual(executions.map(pair => pair.call), supervisor.emittedDelegations);
  const transitions = [];
  for await (const checkpoint of graph.getStateHistory(options)) {
    if (checkpoint.next.includes('capability') || checkpoint.next.includes('delegationBoundary')) {
      transitions.unshift(checkpoint.values.runPendingDelegation);
    }
  }
  assert.deepEqual(transitions, [first, second].flatMap(({ id, capability, objective }, index) => [
    { runId: output.runId, taskId: output.taskId, toolCallId: supervisor.emittedDelegations[index].id,
      item: { id, capability, objective }, briefing: '', goal: task.objective, origin: { source: 'plan' } }, null,
  ]));
  assert.equal(output.runPendingDelegation, null);
  assert.equal(output.runSupervisorState.plan.some(task => 'delegation' in task), false);
  assert.equal(executor.inputs[1].some(message => getAgentMessageLane(message)?.startsWith('capability:')), false);
  assert.equal(output.messages.some(message => getAgentMessageLane(message)?.startsWith('capability:')), false);
  const lastInput = supervisor.inputs.at(-1)!;
  const replayed = lastInput.flatMap(message => AIMessage.isInstance(message)
    ? message.tool_calls?.filter(call => call.name === 'delegate_capability') ?? [] : []);
  assert.deepEqual(replayed, supervisor.emittedDelegations);
  for (const evidence of ['Inspection evidence.', 'Compatibility evidence.']) {
    assert.equal(lastInput.filter(message => message.text.includes(evidence)).length, 1);
  }
});


test('a Plan retry can supply a briefing specific to that execution', async () => {
  const { config } = setup();
  const nextStep = 'The source is verified. Check only the compatibility gap and return the comparison.';
  const supervisor = new ScriptedModel([
    [call('submit_work', { source: 'plan', tasks: [task] }, 'plan'),
      call('delegate_capability', {}, 'plan:execute')],
    call('delegate_capability', { briefing: nextStep }, 'next-step'),
    [call('review_current', { completed: true, reason: 'Comparison checked.' }, 'accept'),
      new AIMessage('Done.')],
  ]);
  const executor = new ScriptedModel([new AIMessage('Source verified.'), new AIMessage('Comparison complete.')]);
  const output = await createOrchestratorGraph({ ...config, models: { ...config.models, act: supervisor, subagent: executor } })
    .invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
      configurable: { thread_id: 'progressive-briefing', registry },
    });
  const executions = readCapabilityExecutions(output.messages);
  assert.equal(executions.length, 2);
  assert.notEqual(executions[0].execution.delegationId, executions[1].execution.delegationId);
  assert.equal(executions[0].execution.workItemId, output.runSupervisorState.plan[0].id);
  assert.equal(executions[1].execution.workItemId, executions[0].execution.workItemId);
  assert.deepEqual(executions.map(({ call, execution }) => [call.id, call.args, execution.briefing]), [
    ['plan:execute', {}, ''], ['next-step', { briefing: nextStep }, nextStep],
  ]);
  assert.equal(executor.inputs[0].some(message => message.text.includes(nextStep)), false);
  assert.equal(executor.inputs[1].filter(message => message.text.includes(nextStep)).length, 1);
  assert.equal(executor.inputs[1].some(message => AIMessage.isInstance(message) && message.text === 'Source verified.'), false);
  assert.ok(supervisor.inputs[1].some(message => ToolMessage.isInstance(message)
    && message.name === 'delegate_capability' && JSON.parse(message.text).delivery.text === 'Source verified.'));
  assert.equal(output.runSupervisorState.plan[0].status, 'completed');
});
