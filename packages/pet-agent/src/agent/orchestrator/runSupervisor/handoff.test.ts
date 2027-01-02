import { isDelegationBriefingMessage, materializeDelegation } from '../delegation';
import { isContextCompactionMessage } from '../contextCompaction';
import { readDelegationDeliveries, readCapabilityExecutions, readCapabilityExecutionPairs } from '../executionMessages';
import assert from 'node:assert/strict';
import { readPublishedNotes } from '../../messages/evidence';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { AIMessage, HumanMessage, RemoveMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { Command, MemorySaver, StateSchema } from '@langchain/langgraph';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { z } from 'zod';
import { z as z4 } from 'zod/v4';
import { createOrchestratorGraph } from '../runtime/graph';
import { buildOrchestratorRunInput } from '../state';
import { compileAgentRegistry } from '../registry';
import { buildReviewCommand, readPendingInterrupt } from '../interrupt';
import { readReplyDeliverables } from '../replyDeliverables';
import { buildReviewSpec } from '../../../types/reviewSpec';
import { xmlTextBlock } from '../../../prompts/xml';
import { defineInstructionDocument } from '../../../types/capability';
import type { AgentToolkit } from '../../../types/toolkit';
import { AuthorizationPolicies, ReviewPolicies } from '../../../autoReview/reviewPolicies';

import {
  ENTRY_ROUTING_LANE,
  EVIDENCE_LANE,
  getAgentMessageDelegationScope,
  getAgentMessageMetadata,
  getAgentMessageLane,
  isCapabilityMessageLane,
  markToolResultAttachment,
  queryAgentMessages,
  setAgentMessageMetadata,
} from '../../messages';
import { readCapabilityCall } from './testingExecution';
import { createRunSupervisorAgent } from './agent';
import { visibleItems } from './testing';

class ScriptedModel extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  readonly lookupBindings: boolean[] = [];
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
  bindTools(tools: { name?: string }[]) {
    this.lookupBindings.push(tools.some(tool => tool.name === 'query_agent_messages'));
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    this.modelTurns.push([...messages]);
    const message = this.responses[this.index++];
    if (!message) throw new Error('Unexpected extra model invocation');
    // Numeric targets in the script are positions in the visible checklist.
    // Each native tool call carries the corresponding stable ID.
    const control = message.tool_calls?.[0];
    if (control?.name === 'delegate_capability' && typeof control.args.item === 'number') {
      control.args.item = visibleItems(messages)[control.args.item].id;
    }
    if (control?.name === 'update_plan' && control.args.complete) {
      control.args.complete = control.args.complete.map((position: number) => visibleItems(messages)[position].id);
    }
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
  const isRoutingTool = (name?: string) => name === 'plan_request' || name === 'continue';
  return messages.filter((message) => ToolMessage.isInstance(message) ? isRoutingTool(message.name)
    : AIMessage.isInstance(message) && message.tool_calls?.some((call) => isRoutingTool(call.name)));
}
function assertVisibleGoal(messages: readonly BaseMessage[], goal: string) {
  const matching = messages.filter(message => message.text.includes(goal));
  assert.equal(matching.length, 1);
  assert.ok(HumanMessage.isInstance(matching[0]));
  assert.equal(getAgentMessageLane(matching[0]), 'goal');
}
function progressMessages(messages: readonly BaseMessage[]) {
  return messages.filter(message => message.id?.startsWith('supervisor-progress:'));
}
function assertBoundaryProgress(messages: readonly BaseMessage[], runId: string, iteration: number) {
  const progress = progressMessages(messages);
  assert.equal(progress.length, 1);
  const [message] = progress;
  assert.ok(HumanMessage.isInstance(message));
  assert.equal(message.id, `supervisor-progress:boundary:${runId}:${iteration}`);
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
  assert.equal(receipts[0].id, execution.messageId);
  const { delivery, ...receipt } = execution.result;
  const native = messages.some(m => getAgentMessageLane(m) === EVIDENCE_LANE && m.text === delivery?.text);
  assert.deepEqual(JSON.parse(receipts[0].text), { ...(native ? receipt : execution.result), message_id: execution.messageId });
  const text = execution.result.delivery?.text;
  assert.ok(text);
  assert.equal(messages.filter(message => message.text.includes(text)).length, 1);
}
function assertPriorWorkerEvidence(messages: readonly BaseMessage[], history: BaseMessage[]) {
  const pairs = readCapabilityExecutionPairs(history);
  assert.ok(pairs.length);
  for (const { call, resultMessage } of pairs) {
    const evidence = messages.filter(message => message.id === resultMessage.id);
    assert.equal(evidence.length, 1);
    assert.ok(AIMessage.isInstance(evidence[0]));
    assert.equal(evidence[0].text, xmlTextBlock('previous_execution', resultMessage.text,
      ` role="data" status="${resultMessage.status}"`));
    assert.ok(!messages.some(message => (AIMessage.isInstance(message) && message.tool_calls?.some(c => c.id === call.id))
      || (ToolMessage.isInstance(message) && message.tool_call_id === call.id)));
  }
}
const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
  name: 'general', description: 'Inspect repositories.', uses: [],
  instructions: defineInstructionDocument({ content: 'Inspect the repository and report evidence.' }),
}] });

function privateInspection(extraTools: AgentToolkit['tools'] = [], review?: AgentToolkit['tools'][number]['review']) {
  const marker = 'Patch location: private-hunk-c18.';
  const attachment = markToolResultAttachment(new HumanMessage({
    id: 'attachment:inspect-hunk', content: [{ type: 'file', mimeType: 'application/pdf', data: 'JVBERi0xLjUK' }],
    response_metadata: { output_version: 'v1' },
  }), 'inspect-hunk');
  let runs = 0;
  const inspect = tool((_args: { file: string }, runtime: ToolRuntime) => {
    runs++;
    return new Command({ update: { messages: [
      new ToolMessage({ name: 'inspect_patch', tool_call_id: runtime.toolCallId!, content: marker }), attachment,
    ] } });
  }, { name: 'inspect_patch', description: 'Inspect a patch hunk.', schema: z.object({ file: z.string() }) });
  return {
    marker, attachment, count: () => runs, call: call('inspect_patch', { file: 'parser.ts' }, 'inspect-hunk'),
    registry: compileAgentRegistry({
      toolkits: [{ name: 'patches', description: 'Patch inspection.', tools: [{ tool: inspect, review }, ...extraTools] }],
      capabilities: [{ name: 'general', description: 'Inspect repositories.', uses: ['patches'],
        instructions: defineInstructionDocument({ content: 'Inspect the repository and report evidence.' }) }],
    }),
  };
}

function outsideEvidence(messages: readonly BaseMessage[]) {
  return messages.filter(m => getAgentMessageLane(m) !== EVIDENCE_LANE);
}

function publishedEvidence(messages: readonly BaseMessage[]) {
  return readPublishedNotes(messages).map(({ message_id, kind, scope, message, results }) =>
    ({ id: message_id, body: { kind, scope, message, results } }));
}

function assertSupervisorInspection(messages: readonly BaseMessage[], inspection: ReturnType<typeof privateInspection>) {
  const [note, result] = messages.filter(m => getAgentMessageLane(m) === EVIDENCE_LANE
    && (m.text === inspection.marker || (AIMessage.isInstance(m) && m.tool_calls?.some(c => c.id === 'inspect-hunk'))));
  assert.ok(AIMessage.isInstance(note) && ToolMessage.isInstance(result));
  assert.equal(result.tool_call_id, note.tool_calls?.[0].id);
  assert.equal(result.text, inspection.marker);
  assert.equal(messages.indexOf(result), messages.indexOf(note) + 1);
  assert.equal(messages.some(m => getAgentMessageMetadata(m).toolResultAttachmentCallId === 'inspect-hunk'), false);
  assert.equal(note.additional_kwargs.reasoning_content, undefined);
  assert.equal(result.artifact, undefined);
}

function queryRecords(model: ScriptedModel, callId: string) {
  const result = model.modelTurns.flat().find(m => ToolMessage.isInstance(m) && m.tool_call_id === callId);
  assert.ok(ToolMessage.isInstance(result) && result.status !== 'error', callId);
  return JSON.parse(result.text).records;
}

function assertInspectionHistory(messages: readonly BaseMessage[], inspection: ReturnType<typeof privateInspection>, visible: boolean) {
  const records = messages.filter(message => message.text.includes(inspection.marker)
    || getAgentMessageMetadata(message).toolResultAttachmentCallId === 'inspect-hunk'
    || (ToolMessage.isInstance(message) && message.tool_call_id === 'inspect-hunk')
    || (AIMessage.isInstance(message) && message.tool_calls?.some(call => call.id === 'inspect-hunk')));
  if (!visible) {
    assert.equal(records.length, 0, 'Unexpected private inspection evidence');
    return records;
  }
  assert.equal(records.length, 3);
  const [request, receipt, attachment] = records;
  assert.ok(AIMessage.isInstance(request) && ToolMessage.isInstance(receipt));
  assert.ok(isDeepStrictEqual(request.tool_calls, inspection.call.tool_calls), 'Private inspection call differs from the fixture');
  assert.equal(receipt.tool_call_id, 'inspect-hunk');
  assert.equal(receipt.name, 'inspect_patch');
  assert.ok(receipt.text === inspection.marker, 'Private inspection receipt differs from the fixture');
  assert.equal(messages.indexOf(receipt), messages.indexOf(request) + 1);
  assert.equal(messages.indexOf(attachment), messages.indexOf(receipt) + 1);
  assert.ok(HumanMessage.isInstance(attachment));
  assert.ok(isDeepStrictEqual(attachment.content, inspection.attachment.content), 'Private inspection attachment differs from the fixture');
  assert.equal(getAgentMessageMetadata(attachment).toolResultAttachmentCallId, receipt.tool_call_id);
  return records;
}

async function workerCheckpoint(saver: MemorySaver, threadId: string, reply: string) {
  for await (const tuple of saver.list({ configurable: { thread_id: threadId } })) {
    if (!tuple.config.configurable?.checkpoint_ns?.startsWith('capability|worker-')) continue;
    const messages = tuple.checkpoint.channel_values.messages as BaseMessage[] | undefined;
    const last = messages?.at(-1);
    if (messages && last && AIMessage.isInstance(last) && last.text === reply) return messages;
  }
  assert.fail('Missing Worker checkpoint for the scripted reply');
}

function firstWorkerInput(worker: ScriptedModel, settled: ReturnType<typeof readCapabilityExecutions>[number]) {
  const scope = settled.result.delivery?.scope;
  assert.ok(scope);
  assert.equal(scope.delegationId, settled.execution.delegationId);
  const input = worker.modelTurns.find(messages => messages.some(message => {
    if (!isDelegationBriefingMessage(message)) return false;
    const { runId, delegationId } = getAgentMessageMetadata(message);
    return runId === scope.runId && delegationId === scope.delegationId;
  }));
  assert.ok(input, `Missing Worker request for item ${settled.execution.workItemId}, delegation ${scope.delegationId}`);
  return input;
}

function inspectionSupervisor(delegationArgs: { briefing?: string } = {}, ...afterDispatch: AIMessage[]) {
  return new ScriptedModel([
    [call('update_plan', { add: [task] }, 'plan-call'),
      call('delegate_capability', { item: 0, ...delegationArgs }, 'plan-call:execute')],
    ...afterDispatch,
    [call('update_plan', { complete: [0] }, 'review-call'),
      new AIMessage('Inspection complete.')],
  ]);
}

function setup(checkpointer = new MemorySaver(), delegationArgs: { briefing?: string } = {}) {
  const supervisor = inspectionSupervisor(delegationArgs);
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
  assert.equal(supervisor.modelTurns.length, 4, 'add → execute → complete → natural reply');
  assert.equal(queryAgentMessages(output.messages).main().select().messages.filter((message) => AIMessage.isInstance(message)
    && !message.tool_calls?.length && message.text === 'Inspection complete.').length, 1);
  assert.deepEqual(visibleItems(supervisor.inputs[0]), []);
  const boundary = supervisor.inputs[1];
  const progress = assertBoundaryProgress(boundary, output.runId, 1);
  assert.equal(boundary.at(-1), progress);
  assert.equal(visibleItems(supervisor.modelTurns[3])[0].status, 'completed');
  assert.deepEqual(readCapabilityExecutions(output.messages).map(record => record.call), supervisor.emittedDelegations);
  assertFirstExecutionEvidence(boundary, output.messages);
  const isProgress = (message: BaseMessage) => message.id === progress.id || message.text === progress.text;
  assert.equal(output.messages.some(isProgress), false);
  assert.equal(output.messages.some((message) => ToolMessage.isInstance(message) && message.name === 'delegate_capability'), true);
  assert.equal(readDelegationDeliveries(output.messages).length, 1);
  assert.equal(output.workQueue?.items[0].status, 'completed');
  assert.equal(output.messages.at(-1)?.text, 'Inspection complete.');
  assert.equal('runCapabilityState' in output, false);
  assert.equal(output.messages.some(message => getAgentMessageLane(message)?.startsWith('capability:')), false);
  const saved = (await graph.getState({ configurable: { thread_id: 'real-handoff' } })).values;
  assert.equal(saved.messages.some((message: BaseMessage) => getAgentMessageLane(message)?.startsWith('capability:')), false);
  assert.equal(saved.workQueue?.items.some((task: object) => 'delegation' in task), false);
  let childOutputSaved = false;
  for await (const entry of config.checkpoint.list({ configurable: { thread_id: 'real-handoff' } })) {
    const messages = entry.checkpoint.channel_values.messages as BaseMessage[] | undefined;
    const namespace = entry.config.configurable?.checkpoint_ns;
    if (!namespace) assert.equal(messages?.some(isProgress) ?? false, false);
    if (!namespace?.startsWith('capability|worker-')) continue;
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
  assert.equal(output.workQueue?.items[0].status, 'completed');
  await rebuilt.invoke(null, options);
  assert.equal(executor.inputs.length, 1);
});

test('fresh Supervisor entry sees complete prior controls, but boundary and Worker do not inherit them', async () => {
  const checkpointer = new MemorySaver();
  const first = setup(checkpointer);
  const options = { configurable: { thread_id: 'session-two-runs', registry } };
  const firstOutput = await first.graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  const second = setup(checkpointer);
  const secondOutput = await second.graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  assert.notEqual(secondOutput.runId, firstOutput.runId);
  assert.equal(readDelegationDeliveries(secondOutput.messages).length, 2);
  const executions = readCapabilityExecutions(secondOutput.messages);
  assert.deepEqual(executions.map(record => record.call.id), ['plan-call:execute', 'plan-call:execute']);
  assert.notEqual(executions[0].execution.delegationId, executions[1].execution.delegationId);
  assert.notEqual(executions[0].messageId, executions[1].messageId);
  const entryResults = secondOutput.messages.filter((message): message is ToolMessage => ToolMessage.isInstance(message) && message.name === 'plan_request');
  assert.deepEqual(entryResults.map(message => message.tool_call_id), ['entry-call', 'entry-call']);
  assert.notEqual(entryResults[0].id, entryResults[1].id);
  assert.ok(second.supervisor.inputs[0].some((message) => message.text === 'Inspection complete.'));
  const previousWork = (messages: BaseMessage[]) =>
    queryAgentMessages(messages).supervisor(firstOutput.runId).select().messages;
  const prior = previousWork(firstOutput.messages);
  assert.deepEqual(prior.filter(ToolMessage.isInstance).map(message => message.name), ['update_plan', 'update_plan']);
  assert.deepEqual(previousWork(secondOutput.messages).map(m => m.id), prior.map(m => m.id));
  const [entry, boundary] = second.supervisor.inputs;
  assert.deepEqual(entry.filter(ToolMessage.isInstance).map(m => m.name),
    ['update_plan', 'delegate_capability', 'update_plan']);
  for (const saved of prior.filter(ToolMessage.isInstance)) {
    const visible = entry.find(m => m.id === saved.id);
    assert.ok(ToolMessage.isInstance(visible));
    assert.ok(!('goal' in JSON.parse(saved.text)));
    assert.deepEqual(JSON.parse(visible.text), JSON.parse(saved.text));
  }
  assert.deepEqual(previousWork(boundary), []);
  assert.deepEqual(previousWork(second.executor.inputs[0]), []);
  assertPriorWorkerEvidence(second.executor.inputs[0], firstOutput.messages);
  assert.deepEqual(readCapabilityExecutions(boundary).map(e => e.messageId), [executions[1].messageId]);
  const reviews = secondOutput.messages.filter(ToolMessage.isInstance).filter(m => m.name === 'update_plan');
  assert.deepEqual(reviews.map(m => m.tool_call_id), ['plan-call', 'review-call', 'plan-call', 'review-call']);
  assert.equal(new Set(reviews.map(m => m.id)).size, 4);
  assert.ok(firstOutput.workQueue && secondOutput.workQueue);
  assert.notEqual(secondOutput.workQueue.items[0].id, firstOutput.workQueue.items[0].id);
});

test('a fresh Once for the same objective sees the prior delivery without reopening its Worker', async () => {
  const checkpoint = new MemorySaver();
  const inspection = privateInspection();
  inspection.call.content = 'Inspecting the patch.';
  const options = { configurable: { thread_id: randomUUID(), registry: inspection.registry } };
  const inspect = async (subagent: ScriptedModel, supervisor = inspectionSupervisor()) => {
    const answer = new ScriptedModel([call('delegate_once', { objective: task.objective }, 'route')]);
    const graph = createOrchestratorGraph({ checkpoint, models: { act: supervisor, answer, subagent } });
    const output = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
    return { output, supervisor, answer };
  };
  const delivery = randomUUID();
  const firstWorker = new ScriptedModel([inspection.call, new AIMessage(delivery)]);
  const first = await inspect(firstWorker);
  assertInspectionHistory(firstWorker.inputs.at(-1)!, inspection, true);
  assert.ok(!first.supervisor.lookupBindings.includes(true));

  const nextWorker = new ScriptedModel([new AIMessage('Checked again.')]);
  const next = await inspect(nextWorker, inspectionSupervisor({}, call('query_agent_messages', {}, 'lookup-retired')));
  const [previous, current] = readCapabilityExecutions(next.output.messages);
  assert.notEqual(current.execution.workItemId, previous.execution.workItemId);
  assert.deepEqual(next.output.workQueue?.items.map(i => i.id), [current.execution.workItemId]);
  // The earlier run is native at entry, then leaves scope when the new item returns.
  assert.equal(next.supervisor.lookupBindings[0], false);
  assert.equal(next.supervisor.lookupBindings.at(-1), true);
  assertSupervisorInspection(next.supervisor.inputs[0], inspection);
  assert.equal(next.supervisor.inputs[0].filter(m => m.text === delivery).length, 1);
  const retired = queryRecords(next.supervisor, 'lookup-retired');
  assert.equal(retired.length, 1);
  assert.equal(retired[0].kind, 'delivery');
  assert.equal(retired[0].work_item_id, previous.execution.workItemId);
  assert.equal(retired[0].message_id, previous.messageId);
  assert.equal(retired[0].delivery.text, delivery);
  assert.equal(retired[0].period, 'previous');
  assertSupervisorInspection(next.supervisor.modelTurns[1], inspection);
  const last = next.supervisor.modelTurns.at(-1)!;
  assertInspectionHistory(last, inspection, false);
  assert.ok(last.some(m => m.text === 'Checked again.' && getAgentMessageLane(m) === EVIDENCE_LANE));
  const lookup = (messages: BaseMessage[]) => messages.find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'lookup-retired');
  const original = lookup(last);
  const saved = lookup(next.output.messages);
  assert.ok(original?.id && saved?.id === original.id);
  assert.notEqual(saved.text, original.text);
  for (const input of [next.answer.inputs[0], nextWorker.inputs[0]]) {
    assert.ok(input.some(message => message.text.includes(delivery)));
    assertInspectionHistory(input, inspection, false);
  }
});

test('unfinished task resumes in a new run from Root evidence, not the old Supervisor transcript', async () => {
  const { config } = setup();
  const goal = randomUUID();
  const answer = new ScriptedModel([call('plan_request', { goal }, 'entry-call')]);
  const firstSupervisor = new ScriptedModel([
    [call('update_plan', { add: [task] }, 'plan-question'),
      call('delegate_capability', { item: 0 }, 'plan-question:execute')],
    new AIMessage({ content: 'Which detail should be checked next?' }),
  ]);
  const options = { configurable: { thread_id: 'unfinished-new-run', registry } };
  const first = await createOrchestratorGraph({ ...config, models: { ...config.models, act: firstSupervisor, answer } })
    .invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  assert.deepEqual(queryAgentMessages(first.messages).goals('all').select().messages.map(message => message.text), [goal]);
  assert.equal(first.workQueue?.items[0].status, 'pending');
  const nextSupervisor = new ScriptedModel([new AIMessage({ content: 'I have the earlier evidence and your new guidance.' })]);
  const second = await createOrchestratorGraph({ ...config, models: { ...config.models, act: nextSupervisor, answer: new ScriptedModel([call('continue', {}, 'continue-entry')]) } })
    .invoke(buildOrchestratorRunInput([new HumanMessage('Check compatibility next.')]), options);
  assert.notEqual(second.runId, first.runId);
  assert.equal('runCapabilityState' in second, false);
  // The plan facts survive the boundary; continue adopts them into the new run.
  assert.deepEqual(second.workQueue, first.workQueue);
  assert.deepEqual(queryAgentMessages(second.messages).goals('all').select().messages.map(message => message.text), [goal]);
  assert.equal(second.workQueueRunId, second.runId);
  const messages = nextSupervisor.inputs[0];
  assert.deepEqual(queryAgentMessages(messages).supervisor(first.runId).select().messages, []);
  const progress = assertBoundaryProgress(messages, second.runId, 0);
  assertFirstExecutionEvidence(messages, first.messages);
  assert.ok(messages.some((message) => HumanMessage.isInstance(message) && message.text === 'Check compatibility next.'));
  assert.ok(messages.some(message => HumanMessage.isInstance(message) && message.text === task.objective));
  assert.deepEqual(queryAgentMessages(messages).goals('all').select().messages, []);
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

test('Entry continue restores private evidence for the adopted Plan item in a new delegation',
  () => verifyContinuedPlan());
test('Entry continue in a different working directory starts fresh Worker context but keeps Supervisor history',
  () => verifyContinuedPlan('workdir'));
test('Entry continue after an authorization change starts fresh Worker context but keeps Supervisor history',
  () => verifyContinuedPlan('authorization'));
test('a Root checkpoint copied to another thread preserves the public delivery and isolates private Worker evidence',
  () => verifyContinuedPlan('thread'));

async function verifyContinuedPlan(changed?: 'workdir' | 'authorization' | 'thread') {
  const { config } = setup();
  const inspection = privateInspection();
  inspection.call.content = 'Checking the patch before verification.';
  const firstReply = 'Repository inspection evidence.';
  const firstWorker = new ScriptedModel([inspection.call, new AIMessage(firstReply)]);
  const resolvedGoal = 'Check the repository against the compatibility requirements.';
  const supplement = 'The deployment target uses Node 24. Verify compatibility with that version.';
  const firstSupervisor = new ScriptedModel([
    call('update_plan', { add: [task] }, 'plan-first'),
    [call('list_work', {}, 'inspect-queue'),
      call('delegate_capability', { item: 0 }, 'plan-first:execute')],
    new AIMessage('Verification remains; waiting for your input.'),
  ]);
  const options = { configurable: { thread_id: 'continue-fresh-executor', registry: inspection.registry },
    context: { workdir: '/work/release' } };
  const first = await createOrchestratorGraph({ ...config, models: { ...config.models, act: firstSupervisor, subagent: firstWorker } })
    .invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  const before = readDelegationDeliveries(first.messages)[0].scope;
  const originalExchange = assertInspectionHistory(firstWorker.modelTurns.at(-1)!, inspection, true);
  const published = publishedEvidence(first.messages);
  assert.deepEqual(published.map(m => m.body.kind), ['progress']);
  assert.equal(published[0].body.results[0].content, inspection.marker);
  assert.equal(readDelegationDeliveries(first.messages)[0].text, firstReply);
  assertInspectionHistory(outsideEvidence(first.messages), inspection, false);
  const details = call('capability_details', { names: [task.capability] }, 'continue-details');
  const nextSupervisor = new ScriptedModel([
    [details, call('delegate_capability', { item: 0 }, 'retry-next-run:execute')],
    [call('update_plan', { complete: [0] }, 'accept-next-run'),
      new AIMessage('Done.')],
  ]);
  const secondReply = 'Fresh verification passed.';
  const executor = new ScriptedModel([new AIMessage(secondReply)]);
  const resumedRegistry = changed === 'authorization'
    ? privateInspection([], ReviewPolicies.required({ authorization: AuthorizationPolicies.exact() })).registry
    : inspection.registry;
  assert.equal(resumedRegistry.authorizationGeneration === inspection.registry.authorizationGeneration, changed !== 'authorization');
  const input = buildOrchestratorRunInput([new HumanMessage(supplement)]);
  // Copy the settled Root state to another thread with the same public item and receipt.
  const continuation = changed === 'thread' ? { ...input, messages: [...first.messages, ...input.messages],
    workQueue: first.workQueue, workQueueRunId: first.workQueueRunId } : input;
  const entry = new ScriptedModel([call('continue', { goal: resolvedGoal }, 'entry-continue')]);
  const second = await createOrchestratorGraph({ ...config, models: {
    act: nextSupervisor, subagent: executor, answer: entry,
  } }).invoke(continuation, {
    configurable: { thread_id: changed === 'thread' ? 'other-continue-thread' : options.configurable.thread_id, registry: resumedRegistry },
    context: { workdir: changed === 'workdir' ? '/work/other' : options.context.workdir },
  });
  // Public deliveries follow main. Private notes stay with the original thread,
  // even when a test copies the entire Root into another thread.
  assert.ok(!nextSupervisor.lookupBindings.includes(true));
  const finalView = nextSupervisor.modelTurns.at(-1)!;
  assert.ok(finalView.some(m => m.text.includes(firstReply)));
  assert.ok(finalView.some(m => m.text === secondReply && getAgentMessageLane(m) === EVIDENCE_LANE));
  if (changed === 'thread') assertInspectionHistory(finalView, inspection, false);
  else assertSupervisorInspection(finalView, inspection);
  const [resumed, afterDetails] = nextSupervisor.modelTurns;
  const visibleGoalIds = (messages: BaseMessage[]) =>
    queryAgentMessages(messages).goals('all').select().messages.map(message => message.id);
  const goals = visibleGoalIds(second.messages);
  assert.equal(goals.length, 2);
  assert.deepEqual(visibleGoalIds(entry.modelTurns[0]), []);
  assert.equal(resumed.some(message => ToolMessage.isInstance(message)
    && message.name === 'update_plan'), false);
  const initialProgress = assertBoundaryProgress(resumed, second.runId, 0);
  const currentItem = assertBoundaryProgress(afterDetails, second.runId, 0);
  assert.equal(currentItem.text, initialProgress.text);
  assert.ok(first.workQueue);
  const itemId = first.workQueue.items[0].id;
  for (const request of [resumed, afterDetails]) {
    assert.equal(request.some(message => HumanMessage.isInstance(message) && message.text.includes(itemId)), true);
    assert.ok(request.some(message => HumanMessage.isInstance(message) && message.text === supplement));
    assert.deepEqual(visibleGoalIds(request), goals.slice(-1));
    assertVisibleGoal(request, resolvedGoal);
  }
  const index = afterDetails.findIndex(message => AIMessage.isInstance(message)
    && message.tool_calls?.some(call => call.id === 'continue-details'));
  assert.ok(index >= 0);
  assert.deepEqual((afterDetails[index] as AIMessage).tool_calls, details.tool_calls);
  const receipt = afterDetails[index + 1];
  assert.ok(ToolMessage.isInstance(receipt));
  assert.equal(receipt.tool_call_id, 'continue-details');
  assert.notEqual(receipt.status, 'error');
  assert.equal(visibleItems(nextSupervisor.modelTurns.at(-1)!)[0].status, 'completed');
  assert.equal(second.messages.some(message => message.id === currentItem.id
    || message.text === currentItem.text || message.text === initialProgress.text), false);
  assert.deepEqual(nextSupervisor.emittedDelegations, call('delegate_capability', { item: itemId }, 'retry-next-run:execute').tool_calls);
  const settled = readCapabilityExecutionPairs(second.messages).at(-1);
  assert.deepEqual(settled?.call, nextSupervisor.emittedDelegations[0]);
  assert.ok(settled?.record.kind === 'executed');
  assert.deepEqual(queryAgentMessages(second.messages).goals('latest').select().messages.map(message => message.text), [resolvedGoal]);
  assert.equal(settled.record.execution.workItemId, itemId);
  assert.equal(settled.record.execution.briefing, '');
  const after = readDelegationDeliveries(second.messages).at(-1)!.scope;
  assert.notEqual(after.runId, before.runId);
  assert.notEqual(after.delegationId, before.delegationId);
  assert.equal(second.workQueue?.items[0].id, itemId);
  assert.equal(second.workQueue?.items[0].status, 'completed');
  assert.equal(executor.inputs.length, 1);
  assert.equal(inspection.count(), 1);
  const resumedExchange = assertInspectionHistory(executor.inputs[0], inspection, changed === undefined);
  if (changed === undefined) {
    assert.deepEqual(resumedExchange.map(message => message.id), originalExchange.map(message => message.id));
    const { thread_id } = options.configurable;
    const original = await workerCheckpoint(config.checkpoint, thread_id, firstReply);
    const continued = await workerCheckpoint(config.checkpoint, thread_id, secondReply);
    const [initial, retry] = readCapabilityExecutions(second.messages);
    assert.deepEqual(before, { lane: 'capability:general', runId: first.runId, delegationId: initial.execution.delegationId });
    assert.deepEqual(after, { lane: 'capability:general', runId: second.runId, delegationId: retry.execution.delegationId });
    const privateTranscript = (messages: BaseMessage[]) => {
      assertInspectionHistory(messages, inspection, true);
      assert.ok(messages.some(message => HumanMessage.isInstance(message) && message.text === task.objective));
      assert.ok(messages.some(isDelegationBriefingMessage));
      // Root inputs and briefings must stay outside the private transcript.
      return messages.filter(message => isCapabilityMessageLane(getAgentMessageLane(message)))
        .map(message => ({ id: message.id, scope: getAgentMessageDelegationScope(message) }));
    };
    const expected = [...originalExchange, original.at(-1)!].map(({ id }) => ({ id, scope: before }));
    assert.deepEqual(privateTranscript(original), expected);
    assert.deepEqual(privateTranscript(continued), [...expected, { id: continued.at(-1)!.id, scope: after }]);
  }
  assertInspectionHistory(outsideEvidence(second.messages), inspection, false);
  for (const messages of [...entry.modelTurns, ...firstSupervisor.modelTurns, ...nextSupervisor.modelTurns]) {
    assertInspectionHistory(outsideEvidence(messages).filter(m =>
      !ToolMessage.isInstance(m) || m.tool_call_id !== 'query-history'), inspection, false);
  }
  for (const turn of nextSupervisor.modelTurns) {
    if (changed === 'thread') assertInspectionHistory(turn, inspection, false);
    else assertSupervisorInspection(turn, inspection);
  }
  // The Worker sees Entry's clarification independently of the task briefing.
  const briefing = executor.inputs[0].find(isDelegationBriefingMessage);
  assert.ok(briefing);
  assert.deepEqual(visibleGoalIds(executor.inputs[0]), goals);
  assertVisibleGoal(executor.inputs[0], resolvedGoal);
  assert.equal(briefing.text.includes(supplement), false);
  assert.ok(executor.inputs[0].some(message => HumanMessage.isInstance(message) && message.text === supplement));
  assertPriorWorkerEvidence(executor.inputs[0], first.messages);
}

test('replanning replaces obsolete work and preserves only the retained item’s private Worker history', async () => {
  const { config } = setup();
  const publish = { ...task, objective: 'Publish the patch.' };
  const independent = { capability: task.capability, objective: 'Check the workspace version separately.' };
  const independentEvidence = 'Workspace version token: private-v29.';
  const independentTool = tool(() => independentEvidence, {
    name: 'check_version', description: 'Check the workspace version.', schema: z.object({}),
  });
  const verification = 'Patch verified.';
  const verify = tool(() => verification, {
    name: 'verify_patch', description: 'Verify the inspected patch.', schema: z.object({}),
  });
  const inspection = privateInspection([{ tool: independentTool }, { tool: verify }]);
  const firstWorker = new ScriptedModel([
    inspection.call, new AIMessage('Inspection is incomplete.'),
    call('check_version', {}, 'version-tool'), new AIMessage('Workspace version checked.'),
  ]);
  const firstSupervisor = new ScriptedModel([
    call('update_plan', { add: [task, publish] }, 'first-item'),
    call('delegate_capability', { item: 0 }, 'first-plan-attempt'),
    call('update_plan', { add: [independent] }, 'independent-work'),
    call('delegate_capability', { item: 2 }, 'independent-attempt'),
    call('update_plan', { complete: [2] }, 'version-done'),
    new AIMessage('The separate version check returned.'),
  ]);
  const options = { configurable: { thread_id: 'interleaved-items', registry: inspection.registry } };
  const first = await createOrchestratorGraph({ ...config, models: { ...config.models, act: firstSupervisor, subagent: firstWorker } })
    .invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  assert.ok(first.workQueue);
  const [item, obsolete, completed] = first.workQueue.items;
  assert.deepEqual(first.workQueue.items.map(i => i.status), ['pending', 'pending', 'completed']);
  const [firstPlan, intervening] = readCapabilityExecutions(first.messages);
  assert.equal(firstPlan.execution.workItemId, item.id);
  assert.equal(intervening.execution.workItemId, completed.id);
  assert.notEqual(intervening.execution.workItemId, item.id);
  const originalExchange = assertInspectionHistory(firstWorker.inputs[1], inspection, true);
  assertInspectionHistory(firstWorkerInput(firstWorker, intervening), inspection, false);
  assert.ok(firstWorker.inputs.at(-1)!.some(message => ToolMessage.isInstance(message)
    && message.tool_call_id === 'version-tool' && message.text === independentEvidence));

  // Removing the completed tail must not make its private Worker available to
  // a new item, even with exactly the same capability and objective.
  const goal = 'Cancel publication, recheck the version now and finish patch verification later.';
  const objective = 'Finish verifying the inspected patch.';
  const planner = new ScriptedModel([
    call('update_plan', { update: [{ id: item.id, objective }], remove: [obsolete.id], add: [independent] }, 'replan'),
    call('delegate_capability', { item: 1 }, 'new-version-check'),
    call('update_plan', { complete: [1] }, 'version-rechecked'),
    new AIMessage('Version rechecked.'),
  ]);
  const freshWorker = new ScriptedModel([new AIMessage('Current version checked.')]);
  const supervisor = createRunSupervisorAgent({ model: planner });
  const replans: (true | undefined)[] = [];
  const revised = await createOrchestratorGraph({
    ...config,
    models: { act: planner, subagent: freshWorker, answer: new ScriptedModel([call('plan_request', { goal }, 'revise')]) },
    runSupervisorRunner: { invoke(input, options) {
      replans.push(input.replan);
      return supervisor.invoke(input, options);
    } },
  }).invoke(buildOrchestratorRunInput([new HumanMessage(goal)]), options);
  assert.deepEqual(replans, [true, undefined], 'only the first handoff asks for a replan');
  assert.deepEqual(visibleItems(planner.inputs[0]), [item, obsolete]);
  assert.ok(revised.workQueue);
  const [retained, removed, added] = revised.workQueue.items;
  assert.deepEqual(retained, { ...item, objective });
  assert.deepEqual(removed, { ...obsolete, status: 'superseded' });
  assert.deepEqual(added, { ...completed, id: added.id });
  assert.ok(!first.workQueue.items.some(i => i.id === added.id));

  const resumedWorker = new ScriptedModel([
    call('verify_patch', {}, 'verify-resumed'), new AIMessage('The inspection is verified.'),
  ]);
  const resumedSupervisor = new ScriptedModel([
    call('delegate_capability', { item: 0 }, 'continued-plan-attempt'),
    call('update_plan', { complete: [0] }, 'accept-continued-plan'),
    new AIMessage('Done.'),
  ]);
  const continued = await createOrchestratorGraph({ ...config, models: {
    act: resumedSupervisor, subagent: resumedWorker, answer: new ScriptedModel([call('continue', {}, 'continue-first-item')]),
  } }).invoke(buildOrchestratorRunInput([new HumanMessage('Finish the earlier inspection.')]), options);
  assert.notEqual(continued.runId, first.runId);
  assert.deepEqual(visibleItems(resumedSupervisor.inputs[0]), [retained]);
  assert.deepEqual(queryAgentMessages(resumedSupervisor.inputs[0]).goals('all').select().messages, []);
  assert.deepEqual(continued.workQueue?.items, [{ ...retained, status: 'completed' }]);
  const executions = readCapabilityExecutions(continued.messages);
  assert.deepEqual(executions.map(({ call, execution }) => [call.id, execution.workItemId]), [
    ['first-plan-attempt', item.id], ['independent-attempt', completed.id],
    ['new-version-check', added.id], ['continued-plan-attempt', item.id],
  ]);
  const retry = executions.at(-1)!;
  assert.equal(retry.execution.task, objective);
  const retryInput = firstWorkerInput(resumedWorker, retry);
  const inheritedExchange = assertInspectionHistory(retryInput, inspection, true);
  assert.deepEqual(inheritedExchange.map(message => message.id), originalExchange.map(message => message.id));
  // Root evidence precedes the restored private exchange and its final report.
  // Only the current briefing and new tool turns follow that report.
  assert.equal(resumedWorker.modelTurns.length, 2);
  const privateStart = retryInput.indexOf(inheritedExchange[0]);
  assertPriorWorkerEvidence(retryInput.slice(0, privateStart), revised.messages);
  assert.deepEqual(retryInput.slice(privateStart, -2), inheritedExchange);
  assert.equal(retryInput.at(-2)?.text, firstPlan.result.delivery?.text);
  const briefing = retryInput.at(-1)!;
  assert.ok(isDelegationBriefingMessage(briefing));
  const afterTool = resumedWorker.modelTurns[1];
  assert.deepEqual(afterTool.slice(0, -2).map(m => m.id), retryInput.map(m => m.id));
  const [request, result] = afterTool.slice(-2);
  assert.ok(AIMessage.isInstance(request) && ToolMessage.isInstance(result));
  assert.equal(request.tool_calls?.[0].id, 'verify-resumed');
  assert.equal(result.tool_call_id, 'verify-resumed');
  assert.equal(result.text, verification);
  const hidden = [retry.execution.delegationId, independent.objective,
    ...readCapabilityExecutions(revised.messages).flatMap(({ execution, messageId }) => [execution.delegationId, messageId])];
  for (const turn of resumedWorker.modelTurns) {
    assert.deepEqual(turn.filter(isDelegationBriefingMessage).map(m => m.id), [briefing.id]);
    const system = turn.filter(SystemMessage.isInstance).map(m => m.text).join('\n');
    assert.ok(system);
    assert.deepEqual(hidden.filter(value => system.includes(value)), []);
  }
  for (const messages of [...freshWorker.modelTurns, first.messages, revised.messages, continued.messages]) {
    assertInspectionHistory(messages, inspection, false);
  }
  for (const messages of [...freshWorker.modelTurns, ...resumedWorker.modelTurns, first.messages, revised.messages, continued.messages]) {
    assert.ok(messages.every(message => !message.text.includes(independentEvidence)
      && !(ToolMessage.isInstance(message) && message.tool_call_id === 'version-tool')
      && !(AIMessage.isInstance(message) && message.tool_calls?.some(call => call.id === 'version-tool'))));
  }
  assert.equal(inspection.count(), 1);
});

test('root stream retains node-level Capability model visibility after tool handoff', async () => {
  const { graph } = setup();
  const stream = await graph.stream(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    streamMode: 'messages', subgraphs: true, configurable: { thread_id: 'handoff-stream', registry },
  });
  let capabilityModelEvents = 0;
  for await (const [namespace] of stream) {
    if (namespace[0] === 'capability') capabilityModelEvents += 1;
  }
  assert.ok(capabilityModelEvents > 0, 'Capability messages must reach the native root stream');
});

test('committed result survives restart without repeating Capability execution', async () => {
  const { graph, config, supervisor, executor } = setup();
  const options = { configurable: { thread_id: 'completed-call-handoff', registry } };
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    ...options, interruptBefore: ['delegationBoundary'],
  });
  const checkpoint = await graph.getState(options);
  assert.equal(checkpoint.values.workQueue?.items[0].status, 'pending');
  assert.ok(checkpoint.values.messages.some((message: BaseMessage) =>
    ToolMessage.isInstance(message) && message.name === 'delegate_capability'));
  assert.equal(executor.inputs.length, 1);
  assert.equal(supervisor.inputs.length, 1);
  await createOrchestratorGraph(config).invoke(null, options);
  assert.equal(executor.inputs.length, 1);
  assert.equal(supervisor.inputs.length, 2);
});

test('Supervisor reads a published batch directly across invoke, stream and a change of item', async () => {
  const checkpoint = new MemorySaver();
  const inspection = privateInspection();
  inspection.call.content = 'Inspecting the parser patch.';
  inspection.call.additional_kwargs.reasoning_content = 'Private rationale.';
  const options = { configurable: { thread_id: 'query-worker-history', registry: inspection.registry } };
  const entry = new ScriptedModel([call('plan_request', { goal: task.objective }, 'start'), call('continue', {}, 'continue')]);
  const worker = new ScriptedModel([inspection.call, new AIMessage('Inspected.'),
    new AIMessage('Verified.'), new AIMessage('Other task done.')]);
  const supervisor = new ScriptedModel([
    call('update_plan', { add: [task, { ...task, objective: 'Check the changelog.' }] }, 'plan'),
    new AIMessage({ ...call('delegate_capability', { item: 0 }, 'inspect'), id: 'inspect-request' }),
    new AIMessage({ id: 'inspection-reply', content: 'Waiting for input.' }),
  ]);
  const open = (act: ScriptedModel) => createOrchestratorGraph({ checkpoint, models: { answer: entry, act, subagent: worker } });
  const first = await open(supervisor).invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  const batchIds = (messages: BaseMessage[]) => messages.filter(m => getAgentMessageLane(m) === EVIDENCE_LANE).map(m => m.id);
  const original = batchIds(supervisor.modelTurns.at(-1)!);
  assert.equal(original.length, 3);
  assert.ok(original.every(Boolean));
  const reloaded = await open(supervisor).getState(options);
  for (const messages of [first.messages, reloaded.values.messages]) {
    assert.equal(readCapabilityExecutionPairs(messages)[0].callMessage.id, 'inspect-request');
    assert.deepEqual(batchIds(messages), original);
    assert.equal(messages.at(-1)?.id, 'inspection-reply');
  }
  assert.ok(first.workQueue);
  const workId = first.workQueue.items[0].id;
  const resumed = new ScriptedModel([
    call('delegate_capability', { item: 0 }, 'verify'),
    call('update_plan', { update: [{ id: workId, objective: 'Summarize verification.' }] }, 'revise'),
    call('delegate_capability', { item: 1 }, 'other'),
    new AIMessage('Done.'),
  ]);
  const stream = await open(resumed).stream(buildOrchestratorRunInput([new HumanMessage('Continue.')]), {
    ...options, streamMode: 'values',
  });
  for await (const state of stream) {
    assertInspectionHistory(outsideEvidence(state.messages), inspection, false);
  }

  const scope = readDelegationDeliveries(first.messages)[0].scope;
  const [progress] = publishedEvidence(first.messages);
  const body = {
    kind: 'progress', scope,
    message: { type: 'ai', content: inspection.call.text,
      tool_calls: [{ id: 'inspect-hunk', name: 'inspect_patch', args: { file: 'parser.ts' } }] },
    results: [{ type: 'tool', name: 'inspect_patch', tool_call_id: 'inspect-hunk', content: inspection.marker }],
  };
  assert.deepEqual(JSON.parse(JSON.stringify(progress.body)), body);
  assert.equal(progress.id, original[0]);
  assert.ok(!supervisor.lookupBindings.includes(true));
  assert.ok(!resumed.lookupBindings.includes(true));
  // The view belongs to this invocation. Editing the task does not rewrite earlier batches.
  for (const turn of resumed.modelTurns) {
    assert.deepEqual(batchIds(turn).slice(0, 3), original);
    assertSupervisorInspection(turn, inspection);
  }
  assert.deepEqual(resumed.modelTurns.at(-1)!.filter(m => getAgentMessageLane(m) === EVIDENCE_LANE)
    .slice(3).map(m => m.text), ['Verified.', 'Other task done.']);
  assert.equal(inspection.count(), 1);
  assertInspectionHistory(outsideEvidence(first.messages), inspection, false);
  assertInspectionHistory(entry.modelTurns[1], inspection, false);
  assertInspectionHistory(worker.modelTurns.at(-1)!, inspection, false);
  assertSupervisorInspection(resumed.modelTurns.at(-1)!, inspection);
  for await (const tuple of checkpoint.list({ configurable: { thread_id: options.configurable.thread_id } })) {
    const namespace = tuple.config.configurable?.checkpoint_ns ?? '';
    if (namespace.startsWith('capability|worker-')) continue;
    const stored = JSON.stringify([tuple.checkpoint.channel_values, tuple.pendingWrites]);
    assert.ok(!stored.includes('Private rationale.'), namespace || 'Root');
    assert.ok(!stored.includes(inspection.attachment.id!), namespace || 'Root');
  }
});

test('Root checkpoint writes retain the public delivery and exclude private Worker evidence', async () => {
  const saver = new MemorySaver();
  const { config } = setup(saver);
  const inspection = privateInspection();
  const delivery = 'The patch was inspected.';
  const worker = new ScriptedModel([inspection.call, new AIMessage(delivery)]);
  const graph = createOrchestratorGraph({ ...config, models: { ...config.models, subagent: worker } });
  const threadId = 'worker-private-return';
  const output = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]),
    { configurable: { thread_id: threadId, registry: inspection.registry } });

  assertInspectionHistory(worker.inputs[1], inspection, true);
  assert.equal(inspection.count(), 1);
  assert.deepEqual(readCapabilityExecutions(output.messages).map(({ result }) => result.delivery?.text), [delivery]);
  assert.deepEqual(publishedEvidence(output.messages), []);
  assert.equal(config.models.act.lookupBindings[0], false);
  assert.equal(config.models.act.lookupBindings.at(-1), false);

  // Completed nested tasks also leave writes on their parent, outside Root.messages.
  let savedPublicDelivery = false;
  for await (const tuple of saver.list({ configurable: { thread_id: threadId, checkpoint_ns: '' } })) {
    const writes = JSON.stringify(tuple.pendingWrites ?? []);
    if (writes.includes(delivery)) savedPublicDelivery = true;
    assert.equal(writes.includes(inspection.marker), false);
    assert.equal(writes.includes('inspect-hunk'), false);
  }
  assert.ok(savedPublicDelivery);
});

test('Capability interrupt resumes the original Worker namespace after a directory change', async () => {
  const briefing = 'Check the relevant source without changing the worktree.';
  const saver = new MemorySaver();
  const { config, supervisor } = setup(saver, { briefing });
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
    new AIMessage({ content: 'Checking the repository.', tool_calls: call('check_repository', {}, 'inner-check').tool_calls }),
    new AIMessage({ content: 'Inspection could not proceed in the new directory.' }),
  ]);
  const graphConfig = { ...config, models: { ...config.models, subagent: executor } };
  const graph = createOrchestratorGraph(graphConfig);
  const options = { configurable: { thread_id: 'review-handoff', registry: reviewedRegistry, reviewCapabilities: { humanReview: true, sessionAuthorization: false },
    globalReviewPolicy: { mode: 'require_authorization' } } };
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  const paused = await graph.getState(options);
  const dispatched = readCapabilityCall(paused.values);
  const [rawCall] = supervisor.emittedDelegations;
  assert.equal(dispatched.id, rawCall.id);
  assert.deepEqual(rawCall.args, { item: dispatched.workItemId, briefing });
  assert.deepEqual(paused.values.runPendingDelegation, {
    runId: paused.values.runId, toolCallId: rawCall.id,
    item: { id: paused.values.workQueue?.items[0].id, ...task }, briefing,
  });
  assert.equal(effects, 0);
  assert.equal(supervisor.inputs.length, 1);
  const output = await createOrchestratorGraph(graphConfig).invoke(
    new Command({ resume: { decisions: [{ reviewId: 'tool-review:check_repository:inner-check', selectedOptionId: 'approve' }] } }),
    { ...options, context: { workdir: '/work/reopened' } },
  );
  assert.equal(effects, 0);
  const receipt = executor.inputs[1].find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'inner-check');
  assert.ok(receipt && ToolMessage.isInstance(receipt));
  assert.equal(JSON.parse(receipt.text).source, 'policy_block');
  assert.equal(supervisor.inputs.length, 2);
  const workerBriefing = materializeDelegation({ task: task.objective, briefing }).text;
  assert.deepEqual(executor.inputs.map(messages => messages.find(isDelegationBriefingMessage)?.text), [workerBriefing, workerBriefing]);
  assert.equal(output.runPendingDelegation, null);
  assert.equal(output.runId, paused.values.runId);
  const notes = publishedEvidence(output.messages);
  assert.equal(notes.length, 1);
  const [blocked] = notes[0].body.results;
  assert.equal(blocked.status, 'error');
  assert.equal(blocked.tool_call_id, receipt.tool_call_id);
  assert.equal(JSON.parse(blocked.content).source, 'policy_block');
  assert.deepEqual(readCapabilityExecutions(output.messages).map(pair => [pair.call, pair.execution.briefing]), [[rawCall, briefing]]);
  assert.equal(readDelegationDeliveries(output.messages).length, 1);
  assert.equal(supervisor.inputs[1].filter((message) => ToolMessage.isInstance(message)
    && message.name === 'delegate_capability').length, 1);
});

test('retrying the same item retains private messages, resets Toolkit state and reviews changed arguments',
  () => verifyReviewedWorkerRetry(true));

test('a later Worker delegation cannot reuse one-time approval for a removed tool call',
  () => verifyReviewedWorkerRetry(false));

async function verifyReviewedWorkerRetry(retainExchange: boolean) {
  const inspections: Array<{ path: string; priorReport: string | null; priorOutput: boolean }> = [];
  const deliverable = { uri: 'artifact://worker/published.md' };
  const firstOutput = 'Published the preliminary report.';
  const secondOutput = 'Checked the second report without publishing.';
  const providerId = 'inspection-call';
  const inspect = tool(({ path, publish }, runtime: ToolRuntime<{ publishedReport: string | null; messages: BaseMessage[] }>) => {
    inspections.push({ path, priorReport: runtime.state.publishedReport,
      priorOutput: runtime.state.messages.some(message => AIMessage.isInstance(message) && message.text === firstOutput) });
    return new Command({ update: {
      ...(publish ? { publishedReport: deliverable.uri } : {}),
      messages: [new ToolMessage({ name: 'inspect_report', tool_call_id: runtime.toolCallId!, content: `Inspected ${path}.` })],
    } });
  }, { name: 'inspect_report', description: 'Inspect a report and optionally publish it.',
    schema: z.object({ path: z.string(), publish: z.boolean() }) });
  const clearInspection = tool((_args, runtime: ToolRuntime<{ messages: BaseMessage[] }>) => {
    const previous = runtime.state.messages.filter(message =>
      (AIMessage.isInstance(message) && message.tool_calls?.some(call => call.id === providerId))
      || (ToolMessage.isInstance(message) && message.tool_call_id === providerId));
    assert.equal(previous.length, 2);
    return new Command({ update: { messages: [
      ...previous.map(message => new RemoveMessage({ id: message.id! })),
      new ToolMessage({ name: 'clear_inspection', tool_call_id: runtime.toolCallId!, content: 'Cleared the original inspection exchange.' }),
    ] } });
  }, { name: 'clear_inspection', description: 'Remove obsolete inspection messages.', schema: z.object({}) });
  const registry = compileAgentRegistry({
    toolkits: [{ name: 'reports', description: 'Inspect reports.',
      tools: [{ tool: inspect, review: ReviewPolicies.required({ authorization: 'exact' }) },
        ...(retainExchange ? [] : [{ tool: clearInspection }])],
      stateSchema: new StateSchema<any>({ publishedReport: z4.string().nullable().default(null) } as never),
      getResult: state => ({ deliverables: typeof state.publishedReport === 'string' ? [{ uri: state.publishedReport }] : [] }),
    }],
    capabilities: [{ name: task.capability, description: 'Inspect reports.', uses: ['reports'],
      instructions: defineInstructionDocument({ content: 'Inspect reports and publish only when requested.' }) }],
  });
  const first = call('inspect_report', { path: 'published.md', publish: true }, providerId);
  const second = call('inspect_report', { path: 'review-only.md', publish: false }, providerId);
  const worker = new ScriptedModel([first, ...(retainExchange ? [] : [call('clear_inspection', {}, 'discard-inspection-call')]),
    new AIMessage(firstOutput), second, new AIMessage(secondOutput)]);
  const supervisor = new ScriptedModel([
    call('update_plan', { add: [task] }, 'report-plan'),
    call('delegate_capability', { item: 0 }, 'publish-first'),
    call('delegate_capability', { item: 0, briefing: 'Check the second report without publishing.' }, 'inspect-second'),
    call('update_plan', { complete: [0] }, 'accept-report-check'),
    new AIMessage('Both inspections returned.'),
  ]);
  const graphConfig = { models: { act: supervisor, subagent: worker,
    answer: new ScriptedModel([call('plan_request', { goal: task.objective }, 'entry-report')]),
  }, checkpoint: new MemorySaver() };
  const options = { configurable: { thread_id: 'reviewed-worker-retry', registry,
    reviewCapabilities: { humanReview: true, sessionAuthorization: true },
    globalReviewPolicy: { mode: 'require_authorization' },
  } };
  const graph = createOrchestratorGraph(graphConfig);
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  const firstReview = readPendingInterrupt(await graph.getState(options));
  assert.ok(firstReview);
  assert.deepEqual(inspections, []);
  const [firstSpec] = firstReview.payload.reviews;
  await graph.invoke(buildReviewCommand(firstReview, {
    interruptId: firstReview.interruptId, value: { decisions: [
      { reviewId: firstSpec.id, selectedOptionId: 'approve-and-authorize-thread' },
    ] },
  }), options);

  const pending = await graph.getState(options);
  const secondReview = readPendingInterrupt(pending);
  assert.ok(secondReview, 'changed args require approval even when the provider reuses its prior ID');
  assert.notEqual(secondReview.interruptId, firstReview.interruptId);
  const [secondSpec] = secondReview.payload.reviews;
  if (retainExchange) assert.notEqual(secondSpec.id, firstSpec.id);
  else assert.equal(secondSpec.id, firstSpec.id);
  assert.ok(secondSpec.view.kind === 'plain' && secondSpec.view.body.includes('review-only.md'));
  assert.deepEqual(inspections, [{ path: 'published.md', priorReport: null, priorOutput: false }]);
  assert.equal(pending.values.sessionToolAuthorizations.records.length, 1);
  assert.equal(worker.inputs.at(-1)!.some(message => ToolMessage.isInstance(message) && message.text === 'Inspected published.md.'),
    retainExchange);

  const result = await createOrchestratorGraph(graphConfig).invoke(buildReviewCommand(secondReview, {
    interruptId: secondReview.interruptId, value: { decisions: [{ reviewId: secondSpec.id, selectedOptionId: 'approve' }] },
  }), options);
  assert.deepEqual(inspections, [{ path: 'published.md', priorReport: null, priorOutput: false },
    { path: 'review-only.md', priorReport: null, priorOutput: true }]);
  const [initial, retried] = readCapabilityExecutions(result.messages);
  assert.equal(initial.execution.workItemId, retried.execution.workItemId);
  assert.deepEqual(initial.result.deliverables, [deliverable]);
  assert.equal(retried.result.status, 'returned');
  assert.equal(retried.result.delivery?.text, secondOutput);
  const saved = await workerCheckpoint(graphConfig.checkpoint, options.configurable.thread_id, secondOutput);
  for (const execution of [initial, retried]) {
    const { delivery } = execution.result;
    assert.ok(delivery);
    const reply = saved.find(message => AIMessage.isInstance(message) && message.text === delivery.text);
    assert.ok(reply);
    assert.deepEqual(getAgentMessageDelegationScope(reply), delivery.scope);
  }
  const receipts = saved.filter(ToolMessage.isInstance).filter(message => message.name === 'inspect_report');
  assert.deepEqual(receipts.map(getAgentMessageDelegationScope), retainExchange
    ? [initial.result.delivery?.scope, retried.result.delivery?.scope] : [retried.result.delivery?.scope]);
  assert.deepEqual(retried.result.deliverables ?? [], []);
  assert.equal(result.workQueue?.items[0].status, 'completed');
  assert.deepEqual(readReplyDeliverables(result.messages.at(-1)), []);
}

test('retrying an incomplete Plan item restores its private Worker tool exchange only to that item', async () => {
  const goal = 'Patch the defect, run its regression test and inspect the release notes.';
  const patch = { capability: 'general', objective: 'Patch the defect and run its regression test.' };
  const followUp = { capability: 'general', objective: 'Inspect the release notes.' };
  const partial = 'The patch is in place. The regression test still needs to run.';
  const unverified = 'The test dependency was installed. The regression test still needs to run.';
  const complete = 'The regression test passed with the patch applied.';
  const retryBriefing = 'Keep the existing patch and run the regression test.';
  const inspection = privateInspection();
  const supervisor = new ScriptedModel([
    [call('update_plan', { add: [patch, followUp] }, 'plan'),
      call('delegate_capability', { item: 0 }, 'attempt-1')],
    [call('list_work', {}, 'review-incomplete'),
      call('delegate_capability', { item: 0, briefing: retryBriefing }, 'attempt-2')],
    call('delegate_capability', { item: 0 }, 'attempt-3'),
    [call('update_plan', { complete: [0] }, 'review-complete'),
      call('delegate_capability', { item: 1 }, 'follow-up')],
    [call('update_plan', { complete: [1] }, 'accept-follow-up'),
      new AIMessage('Done.')],
  ]);
  const executor = new ScriptedModel([inspection.call, new AIMessage(partial), new AIMessage(unverified),
    new AIMessage(complete), new AIMessage('Release notes checked.')]);
  const entry = new ScriptedModel([call('plan_request', { goal }, 'entry-patch')]);
  const config = { models: { answer: entry, act: supervisor, subagent: executor }, checkpoint: new MemorySaver() };
  const options = { configurable: { thread_id: 'multiple-attempts', registry: inspection.registry } };
  await createOrchestratorGraph(config).invoke(buildOrchestratorRunInput([new HumanMessage(goal)]),
    { ...options, interruptAfter: ['delegationBoundary'] });
  const output = await createOrchestratorGraph(config).invoke(null, options);
  const actions = output.messages.flatMap(message => AIMessage.isInstance(message) ? message.tool_calls ?? [] : [])
    .filter(call => ['update_plan', 'list_work', 'delegate_capability'].includes(call.name));
  assert.deepEqual(actions.map(call => call.id), ['plan', 'attempt-1', 'review-incomplete', 'attempt-2', 'attempt-3',
    'review-complete', 'follow-up', 'accept-follow-up']);
  assert.ok(output.workQueue);
  const [item, next] = output.workQueue.items;
  assert.notEqual(item.id, next.id);
  const review = supervisor.modelTurns[3].find(message => ToolMessage.isInstance(message) && message.tool_call_id === 'review-incomplete');
  assert.ok(ToolMessage.isInstance(review));
  assert.deepEqual(JSON.parse(review.text).items, [{ ...patch, id: item.id, status: 'pending' },
    { ...followUp, id: next.id, status: 'pending' }]);
  assert.deepEqual(output.workQueue?.items.map(item => item.status), ['completed', 'completed']);
  const executions = readCapabilityExecutions(output.messages);
  assert.deepEqual(executions.map(({ call, execution, result }) => [call.id, execution.workItemId, execution.briefing, result.delivery?.text]),
    [['attempt-1', item.id, '', partial], ['attempt-2', item.id, retryBriefing, unverified], ['attempt-3', item.id, '', complete],
      ['follow-up', next.id, '', 'Release notes checked.']]);
  assert.equal(new Set(executions.map(({ execution }) => execution.delegationId)).size, 4);
  assert.equal(executor.inputs.length, 5);
  assert.deepEqual(executor.inputs.map(messages => messages.find(isDelegationBriefingMessage)?.text), [
    materializeDelegation({ task: patch.objective, briefing: '' }).text,
    materializeDelegation({ task: patch.objective, briefing: '' }).text,
    materializeDelegation({ task: patch.objective, briefing: retryBriefing }).text,
    materializeDelegation({ task: patch.objective, briefing: '' }).text,
    materializeDelegation({ task: followUp.objective, briefing: '' }).text,
  ]);
  assertInspectionHistory(firstWorkerInput(executor, executions[0]), inspection, false);
  const originalExchange = assertInspectionHistory(executor.inputs[1], inspection, true);
  for (const current of executions.slice(1, 3)) {
    const retry = firstWorkerInput(executor, current);
    const inherited = assertInspectionHistory(retry, inspection, true);
    assert.deepEqual(inherited.map(message => message.id), originalExchange.map(message => message.id));
    assert.ok(retry.some(message => ToolMessage.isInstance(message) && message.tool_call_id === 'attempt-1'
      && JSON.parse(message.text).delivery?.text === partial));
  }
  assert.equal(inspection.count(), 1);
  for (const messages of [firstWorkerInput(executor, executions[3]), ...supervisor.modelTurns, output.messages]) {
    assertInspectionHistory(messages, inspection, false);
  }
});

test('a third delegation restores the new private tool exchange after the Worker removes the inherited one', async () => {
  const updatedMarker = 'Replacement hunk: private-c19.';
  const refresh = tool((_args, runtime: ToolRuntime<{ messages: BaseMessage[] }>) => {
    const inherited = runtime.state.messages.filter(message => getAgentMessageMetadata(message).toolResultAttachmentCallId === 'inspect-hunk'
      || (AIMessage.isInstance(message) && message.tool_calls?.some(call => call.id === 'inspect-hunk'))
      || (ToolMessage.isInstance(message) && message.tool_call_id === 'inspect-hunk'));
    assert.equal(inherited.length, 3);
    return new Command({ update: { messages: [
      ...inherited.map(message => new RemoveMessage({ id: message.id! })),
      new ToolMessage({ name: 'refresh_patch', tool_call_id: runtime.toolCallId!, content: updatedMarker }),
    ] } });
  }, { name: 'refresh_patch', description: 'Replace obsolete inspection evidence.', schema: z.object({}) });
  const inspection = privateInspection([{ tool: refresh }]);
  const replacement = call('refresh_patch', {}, 'fresh-hunk');
  const worker = new ScriptedModel([inspection.call, new AIMessage('Inspected.'), replacement,
    // A fresh write after removal belongs to this delegation even if its ID was in the initial history.
    new AIMessage({ id: inspection.attachment.id, content: 'Refreshed.',
      usage_metadata: { input_tokens: 8, output_tokens: 3, total_tokens: 11 } }), new AIMessage('Verified.')]);
  const supervisor = new ScriptedModel([
    call('update_plan', { add: [task] }, 'plan'),
    ...['first', 'second', 'third'].map(id => call('delegate_capability', { item: 0 }, id)), new AIMessage('Done.'),
  ]);
  const { config } = setup();
  const output = await createOrchestratorGraph({ ...config, models: { ...config.models, act: supervisor, subagent: worker } })
    .invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]),
      { configurable: { thread_id: 'replaced-worker-evidence', registry: inspection.registry } });
  const records = readCapabilityExecutions(output.messages);
  assert.deepEqual(records.map(({ call, execution }) => [call.id, execution.workItemId]),
    ['first', 'second', 'third'].map(id => [id, output.workQueue?.items[0].id]));
  assert.equal(records[1].result.delivery?.text, 'Refreshed.');
  const delivery = output.messages.find(m => m.id === records[1].messageId)!;
  assert.deepEqual(getAgentMessageMetadata(delivery).capabilityTokenUsage, {
    inputTokens: 8, outputTokens: 3, totalTokens: 11,
  });
  assertInspectionHistory(worker.inputs[2], inspection, true);
  const third = worker.inputs[4];
  assertInspectionHistory(third, inspection, false);
  const index = third.findIndex(message => AIMessage.isInstance(message) && message.tool_calls?.some(call => call.id === 'fresh-hunk'));
  assert.ok(index >= 0);
  assert.deepEqual((third[index] as AIMessage).tool_calls, replacement.tool_calls);
  const receipt = third[index + 1];
  assert.ok(ToolMessage.isInstance(receipt) && receipt.tool_call_id === 'fresh-hunk');
  assert.equal(receipt.text, updatedMarker);
  assert.equal(inspection.count(), 1);
});

test('Identical objectives on items A → B → A isolates B and restores A private evidence', async () => {
  const inspection = privateInspection();
  const supervisor = new ScriptedModel([
    call('update_plan', { add: [task] }, 'first-submission'),
    call('delegate_capability', { item: 0 }, 'first-attempt'),
    call('update_plan', { add: [task] }, 'fresh-submission'),
    call('delegate_capability', { item: 1 }, 'fresh-item'), new AIMessage('Both inspections returned.'),
    new AIMessage('The follow-up returned.'),
  ]);
  const executor = new ScriptedModel([inspection.call, new AIMessage('Inspection returned.'),
    new AIMessage('Fresh inspection returned.'), new AIMessage('Follow-up returned.')]);
  const config = { models: { act: supervisor, answer: new ScriptedModel([]), subagent: executor }, checkpoint: new MemorySaver() };
  const graph = createOrchestratorGraph(config);
  const options = { configurable: { thread_id: 'independent-worker-continuation', registry: inspection.registry } };
  const input = buildOrchestratorRunInput([new HumanMessage(task.objective)]);
  await graph.updateState(options, input, 'delegationBoundary');
  const paused = await graph.invoke(null, { ...options, interruptBefore: ['capability'] });
  const selected = paused.runPendingDelegation;
  assert.ok(selected);
  const settled = await graph.invoke(null, options);
  assert.equal(settled.workQueue?.items.length, 2);
  const settledRecords = readCapabilityExecutions(settled.messages);
  assert.equal(settledRecords.length, 2);
  const originalExchange = assertInspectionHistory(executor.modelTurns[1], inspection, true);
  assertInspectionHistory(settled.messages, inspection, false);

  // Exercise the same-item contract by handing the already confirmed item back to Root.
  const briefing = 'Check the private inspection findings.';
  const retryCall = setAgentMessageMetadata(call('delegate_capability', { item: selected.item.id, briefing }, 'second-attempt'),
    { source: 'supervisor', runId: selected.runId });
  const output = await createOrchestratorGraph(config).invoke(new Command({ goto: 'capability', update: {
    messages: [retryCall], runPendingDelegation: { ...selected, briefing, toolCallId: 'second-attempt' },
  } }), options);
  const records = readCapabilityExecutions(output.messages);
  assert.deepEqual(records.map(({ call }) => call.id), ['first-attempt', 'fresh-item', 'second-attempt']);
  const [first, fresh, second] = records.map(record => record.execution);
  assert.equal(first.workItemId, selected.item.id);
  assert.equal(second.workItemId, first.workItemId);
  assert.notEqual(second.delegationId, first.delegationId);
  assert.notEqual(fresh.workItemId, first.workItemId);
  const retryInput = firstWorkerInput(executor, records[2]);
  const inherited = assertInspectionHistory(retryInput, inspection, true);
  assert.deepEqual(inherited.map(message => message.id), originalExchange.map(message => message.id));
  assert.equal(inspection.count(), 1);
  for (const history of [firstWorkerInput(executor, records[1]), ...supervisor.modelTurns, output.messages]) {
    assertInspectionHistory(history, inspection, false);
  }
  assert.deepEqual(output.workQueue, settled.workQueue);
  assert.equal(output.workQueueRunId, settled.workQueueRunId);
});

test('a textless return keeps the plan pending and lets Supervisor choose a second delegation', async () => {
  const { config } = setup();
  const supervisor = new ScriptedModel([
    [call('update_plan', { add: [task] }, 'plan-missing'),
      call('delegate_capability', { item: 0 }, 'plan-missing:execute')],
    [call('list_work', {}, 'retry-missing'),
      call('delegate_capability', { item: 0 }, 'retry-missing:execute')],
    [call('update_plan', { complete: [0] }, 'accept-retry'),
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
  const settled = await graph.getState(options);
  assert.deepEqual(settled.values.workQueue, dispatched.values.workQueue);
  assert.equal(settled.values.workQueueRunId, dispatched.values.workQueueRunId);
  assert.equal(settled.values.runPendingDelegation, null);
  assert.equal(settled.values.runIterationCount, 1);
  assert.equal(settled.values.runTerminalError, null);
  assert.equal('sessionDelegationResults' in settled.values, false);
  assert.equal('taskPauseInterrupt' in settled.values, false);
  const receipt = settled.values.messages.at(-1) as ToolMessage;
  assert.equal(receipt.status, 'success');
  assert.equal(receipt.tool_call_id, readCapabilityCall(dispatched.values).id);
  assert.deepEqual(readCapabilityExecutions(settled.values.messages).at(-1)?.result, { status: 'returned', delivery: null });
  const output = await graph.invoke(null, options);
  const executions = readCapabilityExecutions(output.messages);
  assert.deepEqual(executions.map(({ result }) => result?.status), ['returned', 'returned']);
  assert.notEqual(executions[0].call.id, executions[1].call.id);
  assert.notEqual(executions[0].execution.delegationId, executions[1].execution.delegationId);
  assert.equal(output.workQueue?.items[0].status, 'completed');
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

test('restart preserves the separate Entry goal and original user history for Supervisor and Worker', async () => {
  const { config, executor } = setup();
  const goal = randomUUID();
  const old = { id: 'old-1', capability: 'general', objective: 'Check earlier references.', status: 'pending' as const };
  const answer = new ScriptedModel([call('plan_request', { goal }, 'entry-call')]);
  const supervisor = new ScriptedModel([
    // The new edit can reuse the hidden Entry call ID without changing its receipt.
    [call('update_plan', { remove: [old.id], add: [task] }, 'entry-call'),
      call('delegate_capability', { item: 0 }, 'entry-call:execute')],
    [call('update_plan', { complete: [0] }, 'review-call'),
      new AIMessage('Inspection complete.')],
  ]);
  const graphConfig = { ...config, models: { ...config.models, act: supervisor, answer } };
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
    workQueueRunId: 'previous-run', workQueue: { idPrefix: 'old', items: [old] },
  }, { ...options, interruptBefore: ['runSupervisor'] });
  const saved = await graph.getState(options);
  const [routingCall, confirmation] = entryRoutingRecords(saved.values.messages).slice(-2);
  assert.ok(AIMessage.isInstance(routingCall) && ToolMessage.isInstance(confirmation));
  assert.equal(confirmation.name, 'plan_request');
  assert.equal(confirmation.tool_call_id, routingCall.tool_calls?.[0]?.id);
  assert.equal(confirmation.tool_call_id, 'entry-call');
  for (const message of [routingCall, confirmation]) {
    assert.equal(getAgentMessageLane(message), ENTRY_ROUTING_LANE);
  }
  const savedGoals = queryAgentMessages(saved.values.messages).goals('all').select().messages;
  assert.deepEqual(savedGoals.map(message => message.text), [goal]);
  assert.equal(saved.values.workQueueRunId, 'previous-run');
  assert.deepEqual(saved.values.workQueue?.items, [old]);
  assert.equal(supervisor.inputs.length, 0);
  const output = await createOrchestratorGraph(graphConfig).invoke(null, options);
  assert.deepEqual(queryAgentMessages(output.messages).goals('all').select().messages.map(message => message.toDict()),
    savedGoals.map(message => message.toDict()));
  assert.equal(output.runId, saved.values.runId);
  assert.equal(executor.inputs.length, 1);
  assertVisibleGoal(executor.inputs[0], goal);
  assert.ok(executor.inputs[0].some(message => HumanMessage.isInstance(message) && message.text === rawRequest));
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
    assert.ok(turn.some(message => HumanMessage.isInstance(message) && message.text === rawRequest));
    assertVisibleGoal(turn, goal);
  }
  assert.deepEqual(visibleItems(supervisor.inputs[0]), [old]);
  assert.deepEqual(readCapabilityExecutions(output.messages).map(record => record.execution.task), [task.objective]);
  const planCall = supervisor.modelTurns[1].flatMap(message => AIMessage.isInstance(message) ? message.tool_calls ?? [] : [])
    .find(call => call.name === 'update_plan');
  assert.ok(planCall?.id);
  assert.equal(planCall.id, confirmation.tool_call_id);
  assert.ok(supervisor.modelTurns[1].some(message => ToolMessage.isInstance(message) && message.name === 'update_plan'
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
    assert.equal(saved.values.workQueue, null);
    assert.equal(saved.values.workQueueRunId, null);
  }
});

test('Entry continue can revise the adopted plan and accept its earlier evidence', async () => {
  const { graph, config } = setup();
  const options = { configurable: { thread_id: 'entry-continue-saved-plan', registry } };
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), { ...options, interruptBefore: ['delegationBoundary'] });
  const saved = await graph.getState(options);
  const executor = new ScriptedModel([]);
  const entry = new ScriptedModel([call('continue', {}, 'entry-continue')]);
  const revisedTask = { ...task, objective: 'Verify the repository configuration from the inspection.' };
  assert.ok(saved.values.workQueue);
  const id = saved.values.workQueue.items[0].id;
  const supervisor = new ScriptedModel([
    call('update_plan', { update: [{ id, ...revisedTask }] }, 'revise-saved-plan'),
    [call('update_plan', { complete: [0] }, 'accept-old-evidence'),
      new AIMessage('Done.')],
  ]);
  const output = await createOrchestratorGraph({ ...config, models: { act: supervisor, answer: entry, subagent: executor } })
    .invoke(buildOrchestratorRunInput([new HumanMessage('Continue.')]), options);
  assert.equal(entry.inputs.length, 1);
  assert.equal(executor.inputs.length, 0);
  assert.equal(output.workQueueRunId, output.runId);
  assert.deepEqual(output.workQueue, {
    ...saved.values.workQueue, items: [{ ...revisedTask, id, status: 'completed' }],
  });
  const revised = output.messages.find(message => ToolMessage.isInstance(message) && message.tool_call_id === 'revise-saved-plan');
  assert.ok(ToolMessage.isInstance(revised));
  assert.notEqual(revised.status, 'error');
  assert.deepEqual(JSON.parse(revised.text), { items: [{ ...revisedTask, id, status: 'pending' }] });
  // The native control call stays intact. Only its model-facing result omits
  // the internal goals retained in the checkpoint.
  const request = supervisor.modelTurns[1];
  const receiptIndex = request.findIndex(m => ToolMessage.isInstance(m) && m.tool_call_id === revised.tool_call_id);
  const revision = request[receiptIndex - 1];
  const decision = request[receiptIndex];
  assert.ok(AIMessage.isInstance(revision) && ToolMessage.isInstance(decision));
  assert.deepEqual(revision.tool_calls?.[0]?.args.update, [{ id, ...revisedTask }]);
  assert.equal(decision.tool_call_id, revised.tool_call_id);
  assert.deepEqual(JSON.parse(decision.text), { items: [{ ...revisedTask, id, status: 'pending' }] });
});


test('Entry reuses a failed call ID for a fresh handoff without repeating execution', async () => {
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
  const feedback = entry.inputs[1].at(-1);
  assert.ok(ToolMessage.isInstance(feedback) && feedback.name === 'continue' && feedback.status === 'error');
  const results = output.messages.filter((m): m is ToolMessage => ToolMessage.isInstance(m) && ['continue', 'plan_request'].includes(m.name!));
  // Only the handoff pair is committed from Entry to Root; the failed call is local exploration.
  assert.equal(results.length, 1);
  assert.equal(feedback.tool_call_id, 'reused-call');
  assert.equal(results[0].tool_call_id, feedback.tool_call_id);
  assert.notEqual(results[0].id, feedback.id);
  assert.equal(executor.inputs.length, 1);
  assert.equal(supervisor.inputs.length, 2);
});

test('a Once boundary keeps a rejected retry private and can delegate fresh independent work', async () => {
  const entry = new ScriptedModel([call('delegate_once', { objective: task.objective }, 'route')]);
  const supervisor = new ScriptedModel([
    call('update_plan', { add: [task] }, 'submit'),
    call('delegate_capability', { item: 0 }, 'execute'),
    call('delegate_capability', { item: 'stale' }, 'stale'),
    call('update_plan', { add: [task] }, 'resubmit'),
    call('delegate_capability', { item: 1, briefing: 'Retry the unavailable fixture.' }, 'retry'),
    new AIMessage('The fixture was inspected.'),
  ]);
  const executor = new ScriptedModel([new AIMessage('The fixture was unavailable.'), new AIMessage('Inspection succeeded.')]);
  const graph = createOrchestratorGraph({
    models: { act: supervisor, answer: entry, subagent: executor }, checkpoint: new MemorySaver(),
  });
  const output = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    configurable: { thread_id: 'once-boundary-unavailable', registry },
  });
  const [attempt, feedback] = supervisor.modelTurns[3].slice(-3, -1);
  const settled = supervisor.modelTurns[2];
  assert.deepEqual(settled.filter(ToolMessage.isInstance).map(m => m.name), ['update_plan', 'delegate_capability']);
  assert.deepEqual(readCapabilityExecutions(settled).map(e => e.call.id), ['execute']);
  assert.ok(AIMessage.isInstance(attempt) && ToolMessage.isInstance(feedback));
  assert.equal(feedback.name, 'delegate_capability');
  assert.equal(feedback.tool_call_id, attempt.tool_calls?.[0].id);
  assert.equal(feedback.status, 'error');
  assert.equal(executor.inputs.length, 2);
  const executions = readCapabilityExecutions(output.messages);
  assert.deepEqual(executions.map(record => record.call.id), ['execute', 'retry']);
  assert.notEqual(executions[0].execution.workItemId, executions[1].execution.workItemId);
  assert.equal(output.runPendingDelegation, null);
  const main = queryAgentMessages(output.messages).main().select().messages;
  assert.deepEqual(main.filter(ToolMessage.isInstance).map(message => message.tool_call_id), ['execute', 'retry']);
  assert.equal(main.at(-1)?.text, 'The fixture was inspected.');
});

test('a second item keeps its ID when the first is marked complete', async () => {
  const { config } = setup();
  const compatibility = { ...task, objective: 'Verify compatibility.' };
  const submit = call('update_plan', { add: [task, compatibility] }, 'two-tasks');
  const acceptFirst = call('update_plan', { complete: [0] }, 'accept-first');
  const supervisor = new ScriptedModel([
    [submit, call('delegate_capability', { item: 0 }, 'two-tasks:execute')],
    [acceptFirst, call('delegate_capability', { item: 1 }, 'accept-first:execute')],
    [call('update_plan', { complete: [1] }, 'accept-second'),
      new AIMessage('Done.')],
  ]);
  const executor = new ScriptedModel([new AIMessage('Inspection evidence.'), new AIMessage('Compatibility evidence.')]);
  const graph = createOrchestratorGraph({ ...config, models: { ...config.models, act: supervisor, subagent: executor } });
  const options = { configurable: { thread_id: 'task-owned-delegations', registry } };
  const output = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), options);
  const executions = readCapabilityExecutions(output.messages);
  assert.ok(output.workQueue);
  const [first, second] = output.workQueue.items;
  const decisions = output.messages.filter(AIMessage.isInstance).flatMap(message => message.tool_calls ?? [])
    .filter(call => ['update_plan', 'delegate_capability'].includes(call.name));
  assert.deepEqual(decisions.map(call => [call.name, call.id]), [
    ['update_plan', 'two-tasks'], ['delegate_capability', 'two-tasks:execute'],
    ['update_plan', 'accept-first'], ['delegate_capability', 'accept-first:execute'], ['update_plan', 'accept-second'],
  ]);
  assert.equal(executor.inputs.length, 2);
  const [,, afterFirstReturn, beforeSecondDelegation] = supervisor.modelTurns;
  assertBoundaryProgress(afterFirstReturn, output.runId, 1);
  assertFirstExecutionEvidence(executor.inputs[1], output.messages);
  assertFirstExecutionEvidence(afterFirstReturn, output.messages);
  assert.equal(visibleItems(beforeSecondDelegation)[0].status, 'completed');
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
    assert.deepEqual(JSON.parse(receipts[0].text), { items: [{ ...first, status: firstStatus }, { ...second, status: 'pending' }] });
  }
  assert.deepEqual(executions.map(({ execution }) => execution.workItemId), [first.id, second.id]);
  assert.equal(new Set(executions.map(({ execution }) => execution.delegationId)).size, 2);
  assert.deepEqual(supervisor.emittedDelegations.map(call => call.args), [{ item: first.id }, { item: second.id }]);
  assert.deepEqual(executions.map(pair => pair.call), supervisor.emittedDelegations);
  const transitions = [];
  for await (const checkpoint of graph.getStateHistory(options)) {
    if (checkpoint.next.includes('capability') || checkpoint.next.includes('delegationBoundary')) {
      transitions.unshift(checkpoint.values.runPendingDelegation);
    }
  }
  assert.deepEqual(transitions, [first, second].flatMap(({ id, capability, objective }, index) => [
    { runId: output.runId, toolCallId: supervisor.emittedDelegations[index].id,
      item: { id, capability, objective }, briefing: '' }, null,
  ]));
  assert.equal(output.runPendingDelegation, null);
  assert.equal(output.workQueue?.items.some(task => 'delegation' in task), false);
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
    [call('update_plan', { add: [task] }, 'plan'),
      call('delegate_capability', { item: 0 }, 'plan:execute')],
    call('delegate_capability', { item: 0, briefing: nextStep }, 'next-step'),
    [call('update_plan', { complete: [0] }, 'accept'),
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
  assert.equal(executions[0].execution.workItemId, output.workQueue?.items[0].id);
  assert.equal(executions[1].execution.workItemId, executions[0].execution.workItemId);
  assert.deepEqual(executions.map(({ call, execution }) => [call.id, call.args, execution.briefing]), [
    ['plan:execute', { item: executions[0].execution.workItemId }, ''],
    ['next-step', { item: executions[0].execution.workItemId, briefing: nextStep }, nextStep],
  ]);
  assert.equal(executor.inputs[0].some(message => message.text.includes(nextStep)), false);
  assert.equal(executor.inputs[1].filter(message => message.text.includes(nextStep)).length, 1);
  assert.equal(executor.inputs[1].filter(message => AIMessage.isInstance(message) && message.text === 'Source verified.').length, 1);
  assert.equal(executions[1].result.delivery?.text, 'Comparison complete.');
  assert.ok(supervisor.inputs[1].some(message => ToolMessage.isInstance(message)
    && message.name === 'delegate_capability' && !('delivery' in JSON.parse(message.text))));
  assert.ok(supervisor.inputs[1].some(message => AIMessage.isInstance(message)
    && getAgentMessageLane(message) === EVIDENCE_LANE && message.text === 'Source verified.'));
  assert.equal(output.workQueue?.items[0].status, 'completed');
});

test('a delivered Once stays pending across a completed side request and Root compaction until accepted', async () => {
  const revision = randomUUID();
  const branch = { ...task, objective: 'Check the branch.' };
  const goal = 'Report only the inspected revision.';
  const notes = ['Omit links.', 'Skip the change list.', 'Use plain text.'];
  const answer = new ScriptedModel([
    call('delegate_once', { objective: task.objective }, 'inspect'),
    call('delegate_once', { objective: branch.objective }, 'branch'),
    ...notes.map((_, index) => new AIMessage({ content: 'Understood.',
      ...(index === notes.length - 1 && { usage_metadata: { input_tokens: 99_000, output_tokens: 1, total_tokens: 99_001 } }),
    })),
    call('continue', { goal }, 'resume'),
  ]);
  const act = new ScriptedModel([
    call('update_plan', { add: [task] }, 'plan'),
    call('delegate_capability', { item: 0 }, 'inspect-revision'),
    new AIMessage('Inspection ready. What should I report?'),
    call('update_plan', { add: [branch] }, 'side-request'),
    call('delegate_capability', { item: 1 }, 'inspect-branch'),
    call('update_plan', { complete: [1] }, 'finish-branch'),
    new AIMessage('Current branch: main.'),
    call('update_plan', { complete: [0] }, 'accept-revision'),
    new AIMessage(revision),
  ]);
  const subagent = new ScriptedModel([new AIMessage(revision), new AIMessage('main')]);
  const observe = new ScriptedModel([new AIMessage(`Inspected revision: ${revision}`)]);
  const graph = createOrchestratorGraph({
    checkpoint: new MemorySaver(), contextWindowTokens: 100_000, models: { act, answer, subagent, observe },
  });
  const options = { configurable: { thread_id: randomUUID(), registry } };
  const turn = (text: string) => graph.invoke(buildOrchestratorRunInput([new HumanMessage(text)]), options);
  const first = await turn(task.objective);
  assert.ok(first.workQueue);
  const [pending] = first.workQueue.items;
  assert.equal(pending.status, 'pending');
  assert.equal(readCapabilityExecutions(first.messages)[0].result.delivery?.text, revision);
  const second = await turn(branch.objective);
  assert.ok(second.workQueue);
  const plan = second.workQueue.items;
  assert.deepEqual(plan[0], pending);
  assert.deepEqual(plan.map(item => item.status), ['pending', 'completed']);

  // Move the original receipt outside the retained suffix before resuming.
  for (const note of notes) await turn(note);
  const resumeAt = act.modelTurns.length;
  const resumed = await turn('Continue with just the revision.');
  assert.ok(observe.inputs[0].some(message => message.text.includes(revision)));
  const resumedInput = act.modelTurns[resumeAt];
  for (const messages of [answer.inputs.at(-1)!, resumedInput]) {
    assert.ok(messages.find(isContextCompactionMessage)?.text.includes(revision));
  }
  assertVisibleGoal(resumedInput, goal);
  assert.deepEqual(visibleItems(resumedInput), [pending]);
  assert.equal(readCapabilityExecutions(resumed.messages).filter(record => record.execution.workItemId === pending.id).length, 1);
  assert.ok(!readCapabilityExecutions(resumedInput).some(record => record.execution.workItemId === pending.id));
  assert.deepEqual(resumed.workQueue?.items, [{ ...pending, status: 'completed' }]);
  assert.equal(resumed.messages.at(-1)?.text, revision);
});

test('Root compaction allows the same dispatch call ID and keeps same-run Evidence native', async () => {
  const inspection = privateInspection();
  const others = [2, 3, 4, 5, 6];
  const act = new ScriptedModel([
    call('update_plan', { add: [task, { ...task, objective: 'Other work.' }] }, 'plan'),
    call('delegate_capability', { item: 0 }, 'repeat'),
    ...others.map(i => call('delegate_capability', { item: 1 }, 'other-' + i)),
    call('delegate_capability', { item: 0 }, 'repeat'),
    new AIMessage('Done.'),
  ]);
  // Evict the first dispatch from the main tail, keeping its published batch.
  inspection.call.content = 'Inspecting the original patch.';
  const observe = new ScriptedModel([new AIMessage('The patch was inspected.')]);
  const graph = createOrchestratorGraph({
    checkpoint: new MemorySaver(), contextWindowTokens: 100_000, subagentContextWindowTokens: 200_000,
    models: { act, observe, answer: new ScriptedModel([call('plan_request', { goal: task.objective }, 'start')]),
      subagent: new ScriptedModel([inspection.call, new AIMessage('Inspected.'),
        ...others.slice(0, -1).map(i => new AIMessage('Other ' + i)),
        new AIMessage({ content: 'Other work done.', usage_metadata: {
          input_tokens: 99_000, output_tokens: 1, total_tokens: 99_001,
        } }), new AIMessage('Nothing new.')]),
    },
  });
  const output = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    configurable: { thread_id: 'reused-dispatch', registry: inspection.registry }, recursionLimit: 200,
  });
  assert.equal(observe.inputs.length, 1);
  const first = readCapabilityExecutions(act.modelTurns[2])[0];
  const last = readCapabilityExecutions(output.messages).at(-1)!;
  assert.equal(first.call.id, 'repeat');
  assert.equal(last.call.id, first.call.id);
  assert.notEqual(last.messageId, first.messageId);
  assert.equal(readCapabilityExecutions(output.messages)[0].messageId, first.messageId);
  const lastInput = act.modelTurns.at(-1)!;
  assert.ok(!act.lookupBindings.includes(true));
  assertSupervisorInspection(lastInput, inspection);
  assert.equal(publishedEvidence(lastInput)[0].body.scope.delegationId, first.execution.delegationId);
  assert.notEqual(first.execution.delegationId, last.execution.delegationId);
  assert.equal(inspection.count(), 1);
});
