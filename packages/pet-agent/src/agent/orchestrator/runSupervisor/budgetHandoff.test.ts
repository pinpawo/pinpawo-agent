import { createContextCompactionMessage } from '../contextCompaction';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { countTokensApproximately } from 'langchain';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { RunnableConfig } from '@langchain/core/runnables';
import { MemorySaver } from '@langchain/langgraph';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { defineInstructionDocument } from '../../../types/capability';
import { defineToolkit, type ToolDefinition } from '../../../types/toolkit';
import { ReviewPolicies } from '../../../autoReview/reviewPolicies';
import { SUBAGENT_BUDGET_HANDOFF_EVENT } from '../../../subagent/createSubagent';
import { getAgentMessageDelegationScope, queryAgentMessages } from '../../messages';
import { readMessagesTokenUsage } from '../../tokenUsage';
import { isDelegationBriefingMessage } from '../delegation';
import { readCapabilityExecutions } from '../executionMessages';
import { buildReviewCommand, readPendingInterrupt } from '../interrupt';
import { compileAgentRegistry } from '../registry';
import { createOrchestratorGraph, type OrchestratorGraph } from '../runtime/graph';
import { buildOrchestratorRunInput } from '../state';
import { visibleItems } from './testing';

function call(name: string, args: Record<string, unknown>, id: string) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
}

class ScriptedModel extends BaseChatModel {
  private index = 0;
  readonly inputs: BaseMessage[][] = [];
  constructor(private readonly responses: AIMessage[]) { super({}); }
  _llmType() { return 'budget-handoff-script'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push(messages);
    const message = this.responses[this.index++];
    if (!message) throw new Error('Unexpected model invocation');
    const control = message.tool_calls?.[0];
    if (control?.name === 'delegate_capability') control.args.item = visibleItems(messages)[control.args.item ?? 0].id;
    if (control?.name === 'update_plan' && control.args.complete) control.args.complete = [visibleItems(messages)[0].id];
    return { generations: [{ message, text: message.text }] };
  }
}

class BudgetExecutor extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  readonly toolCounts: number[] = [];
  private boundToolCount = 0;
  _llmType() { return 'budget-handoff-executor'; }
  bindTools(tools: unknown[]) {
    this.boundToolCount = tools.length;
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push([...messages]);
    this.toolCounts.push(this.boundToolCount);
    const turn = this.inputs.length;
    const finalNotice = messages.some(message => ToolMessage.isInstance(message)
      && message.name === 'runtime_budget_status' && JSON.parse(message.text).phase === 'finalize');
    const message = finalNotice ? new AIMessage('Inspection partially complete; verification remains.')
      : turn <= 100 ? call('probe', {}, `probe-${turn}`) : new AIMessage('Verification complete.');
    return { generations: [{ message, text: message.text }] };
  }
}

function noticePhases(messages: BaseMessage[]) {
  const phases: string[] = [];
  for (let i = 0; i < messages.length; i++) {
    const result = messages[i];
    if (!ToolMessage.isInstance(result) || result.name !== 'runtime_budget_status') continue;
    const invocation = messages[i - 1];
    assert.ok(AIMessage.isInstance(invocation));
    assert.equal(invocation.additional_kwargs.pinpawo && (invocation.additional_kwargs.pinpawo as Record<string, unknown>).runtimeNotice, 'subagent_budget');
    assert.equal(result.additional_kwargs.pinpawo && (result.additional_kwargs.pinpawo as Record<string, unknown>).runtimeNotice, 'subagent_budget');
    assert.equal(invocation.tool_calls?.length, 1);
    assert.equal(invocation.tool_calls[0].name, 'runtime_budget_status');
    assert.equal(invocation.tool_calls[0].id, result.tool_call_id);
    const data = JSON.parse(result.text);
    assert.equal(typeof data.instruction, 'string');
    assert.ok(data.instruction.trim());
    assert.deepEqual([data.iteration, data.maxIterations, data.remainingModelCalls], data.phase === 'prepare' ? [91, 100, 10] : [100, 100, 1]);
    phases.push(data.phase);
  }
  return phases;
}

async function streamHandoffEvents(graph: OrchestratorGraph, options: RunnableConfig) {
  const stream = await graph.stream(null, {
    ...options, streamMode: 'custom', subgraphs: true, interruptBefore: ['runSupervisor'],
  });
  const events = [];
  for await (const [, payload] of stream) {
    const event = payload as { name: string; data: { reason: string; phase: string } };
    if (event.name === SUBAGENT_BUDGET_HANDOFF_EVENT) events.push(event.data);
  }
  return events;
}

test('budget handoff returns partial work and permits a fresh delegation of the same pending plan item', async () => {
  let probes = 0;
  const toolkit = defineToolkit({
    name: 'probe_toolkit', description: 'Inspect evidence.',
    tools: [{ tool: tool(() => { probes += 1; return 'Observed.'; }, {
      name: 'probe', description: 'Inspect evidence.', schema: z.object({}),
    }) }],
  });
  const registry = compileAgentRegistry({ toolkits: [toolkit], capabilities: [{
    name: 'general', description: 'Inspect evidence.', uses: ['probe_toolkit'],
    instructions: defineInstructionDocument({ content: 'Inspect and report evidence.' }),
  }] });
  const task = { capability: 'general', objective: 'Inspect the repository.' };
  const goal = 'Verify the repository evidence.';
  const input = buildOrchestratorRunInput([new HumanMessage(task.objective)]);
  const first = { briefing: 'Inspect the repository.' };
  const second = { briefing: 'Finish verification.' };
  const supervisor = new ScriptedModel([
    call('update_plan', { add: [task] }, 'plan'),
    call('delegate_capability', first, 'first'),
    call('delegate_capability', second, 'second'),
    call('update_plan', { complete: [0] }, 'accept'),
    new AIMessage('Done.'),
  ]);
  const executor = new BudgetExecutor({});
  const checkpoint = new MemorySaver();
  const graph = createOrchestratorGraph({
    models: { act: supervisor, answer: new ScriptedModel([call('plan_request', { goal }, 'entry')]), subagent: executor },
    checkpoint,
  });
  const options = { configurable: { thread_id: 'budget-handoff', registry } };
  await graph.invoke(input, {
    ...options, interruptBefore: ['capability'],
  });
  const before = await graph.getState(options);
  assert.ok(before.values.workQueue);
  const item = { ...task, id: before.values.workQueue.items[0].id };
  assert.deepEqual(before.values.runPendingDelegation, {
    runId: input.runId, toolCallId: 'first', item, briefing: first.briefing,
  });
  const handoffEvents = await streamHandoffEvents(graph, options);
  const partial = await graph.getState(options);
  assert.equal(partial.values.runPendingDelegation, null);
  assert.equal(partial.values.workQueue?.items[0].status, 'pending');
  assert.equal(partial.values.workQueue?.items[0].id, item.id);
  const firstResult = readCapabilityExecutions(partial.values.messages);
  assert.equal(firstResult.length, 1);
  assert.equal(firstResult[0].result.status, 'returned');
  assert.equal(firstResult[0].result.delivery?.text, 'Inspection partially complete; verification remains.');
  assert.equal(probes, 99);
  assert.equal(executor.inputs.length, 100);
  assert.ok(executor.toolCounts.slice(0, 100).every(count => count === executor.toolCounts[0] && count > 0));
  const systems = executor.inputs.slice(0, 100).map(messages => messages.find(message => message._getType() === 'system')?.text);
  assert.ok(systems[0]);
  assert.ok(systems.every(system => system === systems[0]));
  assert.deepEqual(noticePhases(executor.inputs[89]), []);
  assert.deepEqual(noticePhases(executor.inputs[90]), ['prepare']);
  assert.deepEqual(noticePhases(executor.inputs[98]), ['prepare']);
  assert.deepEqual(noticePhases(executor.inputs[99]), ['prepare', 'finalize']);
  assert.equal(handoffEvents.length, 2);
  assert.deepEqual(handoffEvents[0], { iteration: 91, maxIterations: 100, remainingModelCalls: 10, phase: 'prepare', reason: 'model_calls' });
  assert.deepEqual(handoffEvents.at(-1), { iteration: 100, maxIterations: 100, remainingModelCalls: 1, phase: 'finalize', reason: 'model_calls' });

  const savedHistories: BaseMessage[][] = [];
  for await (const tuple of checkpoint.list(options)) {
    const messages = tuple.checkpoint.channel_values.messages;
    if (Array.isArray(messages)) savedHistories.push(messages as BaseMessage[]);
  }
  assert.ok(savedHistories.some(messages => {
    try { return JSON.stringify(noticePhases(messages)) === JSON.stringify(['prepare', 'finalize']); }
    catch { return false; }
  }), 'the child checkpoint retains both paired notices');

  const output = await graph.invoke(null, options);
  assert.equal(output.runPendingDelegation, null);
  const executions = readCapabilityExecutions(output.messages);
  assert.equal(executions.length, 2);
  assert.deepEqual(executions.map(({ result }) => result.status), ['returned', 'returned']);
  assert.equal(executions[0].execution.workItemId, output.workQueue?.items[0].id);
  assert.equal(executions[1].execution.workItemId, executions[0].execution.workItemId);
  assert.deepEqual(executions.map(({ call }) => [call.id, call.args]), [['first', { ...first, item: item.id }], ['second', { ...second, item: item.id }]]);
  assert.notEqual(executions[0].execution.delegationId, executions[1].execution.delegationId);
  assert.equal(output.workQueue?.items[0].status, 'completed');
  assert.equal(executor.inputs.length, 101);
  const prior = executor.inputs[100].find(message => ToolMessage.isInstance(message) && message.name === 'delegate_capability') as ToolMessage | undefined;
  assert.ok(prior);
  assert.equal(JSON.parse(prior.text).delivery.text, firstResult[0].result.delivery?.text);
  const resultMessages = output.messages.filter((message: BaseMessage) => ToolMessage.isInstance(message) && message.name === 'delegate_capability') as ToolMessage[];
  assert.deepEqual(resultMessages.map(message => message.status), ['success', 'success']);
  assert.deepEqual(queryAgentMessages(output.messages).goals('all').select().messages.map(message => message.text), [goal]);
});

const privateEvidence = 'Observed private probe evidence.';
const privateSummary = 'Private finding from the probe.';

class ContextBudgetExecutor extends ScriptedModel {
  readonly summaries: BaseMessage[][] = [];
  readonly toolChoices: unknown[] = [];
  private boundToolChoice: unknown;
  _llmType() { return 'context-budget-handoff-executor'; }
  bindTools(_tools?: unknown[], options?: Record<string, unknown>) {
    this.boundToolChoice = options?.tool_choice;
    return this;
  }
  async invoke(...[input, options]: Parameters<BaseChatModel['invoke']>) {
    if (options?.metadata?.lc_source !== 'summarization') return super.invoke(input, options);
    const messages = BaseChatModel._convertInputToPromptValue(input).toChatMessages();
    this.summaries.push(messages);
    const found = messages.some(m => m.text.includes(privateEvidence) || m.text.includes(privateSummary));
    return new AIMessageChunk({
      content: found ? privateSummary : 'No finding yet.',
      usage_metadata: { input_tokens: 20, output_tokens: 2, total_tokens: 22 },
    });
  }
  async _generate(messages: BaseMessage[]) {
    this.toolChoices.push(this.boundToolChoice);
    return super._generate(messages);
  }
}

function probeRegistry(probe: () => string, ...extra: ToolDefinition[]) {
  const toolkit = defineToolkit({
    name: 'context_probe_toolkit', description: 'Inspect evidence.',
    tools: [{ tool: tool(probe, {
      name: 'probe', description: 'Inspect evidence.', schema: z.object({}),
    }) }, ...extra],
  });
  return compileAgentRegistry({ toolkits: [toolkit], capabilities: [{
    name: 'general', description: 'Inspect evidence.', uses: ['context_probe_toolkit'],
    instructions: defineInstructionDocument({ content: 'Inspect and report evidence.' }),
  }] });
}

async function verifyContextHandoff(mode: 'disabled' | 'fresh-history' | 'retained-history',
  privateContext: 'available' | 'reused-id' | 'over-budget' = 'available') {
  const compact = mode !== 'disabled';
  const useSmallerWindowOnRetry = privateContext === 'over-budget';
  const probeEvidence = useSmallerWindowOnRetry ? privateEvidence.repeat(2_000) : privateEvidence;
  let probes = 0;
  const registry = probeRegistry(() => { probes += 1; return probeEvidence; });
  const task = { capability: 'general', objective: 'Inspect the repository.' };
  const history = mode === 'fresh-history'
    ? Array.from({ length: 14 }, () => new HumanMessage('Prior transcript history.'))
    : mode === 'retained-history' ? [createContextCompactionMessage('Durable facts from a prior round.', 30)] : [];
  const input = buildOrchestratorRunInput([...history, new HumanMessage(task.objective)]);
  const supervisor = new ScriptedModel([
    call('update_plan', { add: [task] }, 'context-plan'),
    call('delegate_capability', { briefing: 'Inspect the repository.' }, 'context-first'),
    call('delegate_capability', { briefing: 'Reuse the inspection and finish verification.' }, 'context-second'),
    call('update_plan', { complete: [0] }, 'context-accept'),
    new AIMessage('Done.'),
  ]);
  const reuseId = privateContext === 'reused-id';
  const probe = call('probe', {}, reuseId ? 'context-second' : 'context-probe');
  const tokens = useSmallerWindowOnRetry ? 77_000 : 11_000;
  probe.usage_metadata = { input_tokens: tokens, output_tokens: 10, total_tokens: tokens + 10 };
  const executor = new ContextBudgetExecutor([
    probe, new AIMessage('Inspection partially complete; verification remains.'), new AIMessage('Verification complete.'),
  ]);
  const observe = new ScriptedModel(mode === 'fresh-history' ? [new AIMessage('Historical context summarized.')] : []);
  const checkpoint = new MemorySaver();
  let workerContextSaved = false;
  const put = checkpoint.put.bind(checkpoint);
  checkpoint.put = (config, ...args) => {
    if (config.configurable?.checkpoint_ns?.startsWith('capability|worker-')) workerContextSaved = true;
    return put(config, ...args);
  };
  const graphConfig = {
    models: { act: supervisor, answer: new ScriptedModel([call('plan_request', { goal: task.objective }, 'context-entry')]), subagent: executor,
      ...(compact ? { observe } : {}) },
    ...(compact ? { contextWindowTokens: 12_000 } : {}),
    subagentContextWindowTokens: useSmallerWindowOnRetry ? 100_000 : 12_000,
    checkpoint,
  };
  const graph = createOrchestratorGraph(graphConfig);
  const options = { configurable: { thread_id: 'context-budget-handoff', registry } };
  await graph.invoke(input, {
    ...options, interruptBefore: ['capability'],
  });
  const before = await graph.getState(options);
  const handoffEvents = await streamHandoffEvents(graph, options);
  const partial = await graph.getState(options);
  const firstResult = readCapabilityExecutions(partial.values.messages);
  assert.equal(partial.values.workQueue?.items[0].status, 'pending');
  assert.equal(partial.values.workQueue?.items[0].id, before.values.workQueue?.items[0].id);
  assert.equal(firstResult.length, 1);
  assert.equal(firstResult[0].result.status, 'returned');
  assert.equal(firstResult[0].result.delivery?.text, 'Inspection partially complete; verification remains.');
  assert.equal(probes, 1);
  assert.equal(executor.inputs.length, 2, 'handoff is generated by the normal model call, without a summarizer');
  assert.equal(executor.summaries.length, 0);
  assert.equal(executor.toolChoices[1], 'none');
  const noticeIndex = executor.inputs[1].findIndex(message => ToolMessage.isInstance(message)
    && message.name === 'runtime_budget_status');
  assert.ok(noticeIndex > 0);
  const notice = executor.inputs[1][noticeIndex] as ToolMessage;
  const noticeCall = executor.inputs[1][noticeIndex - 1] as AIMessage;
  assert.ok(AIMessage.isInstance(noticeCall));
  assert.equal(noticeCall.tool_calls?.[0].id, notice.tool_call_id);
  assert.deepEqual(getAgentMessageDelegationScope(noticeCall), firstResult[0].result.delivery?.scope);
  assert.deepEqual(getAgentMessageDelegationScope(notice), firstResult[0].result.delivery?.scope);
  const noticeData = JSON.parse(notice.text);
  assert.equal(noticeData.phase, 'finalize');
  assert.equal(noticeData.reason, 'context_window');
  assert.equal(noticeData.iteration, 2);
  assert.equal(handoffEvents.length, 1);
  assert.equal(handoffEvents[0].reason, 'context_window');
  assert.equal(handoffEvents[0].phase, 'finalize');

  const privateProbe = executor.inputs[1].find(message => ToolMessage.isInstance(message) && message.name === 'probe');
  assert.ok(ToolMessage.isInstance(privateProbe));
  assert.equal(privateProbe.text, probeEvidence);
  assert.ok(executor.inputs[1].some(message => AIMessage.isInstance(message)
    && message.tool_calls?.some(call => call.id === privateProbe.tool_call_id && call.name === 'probe')));
  assert.ok(workerContextSaved, 'the first delegation wrote to the work item checkpoint');
  const retryGraph = useSmallerWindowOnRetry
    ? createOrchestratorGraph({ ...graphConfig, subagentContextWindowTokens: 12_000 }) : graph;
  const output = await retryGraph.invoke(null, options);
  const executions = readCapabilityExecutions(output.messages);
  assert.equal(executions.length, 2);
  assert.deepEqual(executions.map(({ result }) => result.status), ['returned', 'returned']);
  assert.equal(executions[0].execution.workItemId, output.workQueue?.items[0].id);
  assert.equal(executions[1].execution.workItemId, executions[0].execution.workItemId);
  if (reuseId) assert.equal(executions[1].call.id, privateProbe.tool_call_id);
  assert.notEqual(executions[0].execution.delegationId, executions[1].execution.delegationId);
  assert.equal(output.workQueue?.items[0].status, 'completed');
  assert.equal(executor.inputs.length, 3);
  assert.equal(probes, 1);
  const retryInput = executor.inputs[2];
  if (mode === 'fresh-history') {
    const beforeCount = executor.inputs[0].filter(message => message.text === 'Prior transcript history.').length;
    assert.equal(beforeCount, 14);
    assert.ok(retryInput.filter(message => message.text === 'Prior transcript history.').length < beforeCount,
      'the second delegation receives less inherited history');
    assert.ok(partial.values.messages.some((message: BaseMessage) => message.text.includes('Historical context summarized.')));
    assert.ok(retryInput.some(message => message.text.includes('Historical context summarized.')));
  }
  if (mode === 'retained-history') {
    const priorSummary = (messages: BaseMessage[]) =>
      messages.find(message => message.text.includes('Durable facts from a prior round.'));
    assert.ok(priorSummary(executor.inputs[0])?.id);
    assert.equal(priorSummary(retryInput)?.id, priorSummary(executor.inputs[0])?.id);
  }
  const prior = retryInput.find(message => ToolMessage.isInstance(message)
    && message.tool_call_id === executions[0].call.id);
  assert.ok(ToolMessage.isInstance(prior));
  assert.equal(JSON.parse(prior.text).delivery.text, firstResult[0].result.delivery?.text);
  assert.ok(retryInput.some(message => AIMessage.isInstance(message)
    && message.tool_calls?.some(call => call.id === prior.tool_call_id && call.name === 'delegate_capability')));
  const priorProbe = retryInput.find(message => ToolMessage.isInstance(message) && message.name === 'probe');
  if (!useSmallerWindowOnRetry) {
    assert.equal(executor.summaries.length, 0);
    assert.ok(ToolMessage.isInstance(priorProbe));
    assert.equal(priorProbe.text, privateEvidence);
    assert.equal(retryInput.filter(message => AIMessage.isInstance(message)
      && message.tool_calls?.some(call => call.id === priorProbe.tool_call_id && call.name === 'probe')).length, 1);
  } else {
    assert.ok(executor.summaries.flat().some(message => message.text.includes(privateEvidence)));
    assert.equal(retryInput.filter(message => message.text.includes(privateSummary)).length, 1);
    assert.equal(priorProbe, undefined);
    assert.ok(!retryInput.some(message => AIMessage.isInstance(message) && message.tool_calls?.some(call => call.name === 'probe')));
    assert.ok(!retryInput.some(message => message.text.includes(privateEvidence)));
  }
  for (const messages of [partial.values.messages, output.messages, ...supervisor.inputs]) {
    assert.ok(!JSON.stringify(messages).includes(privateEvidence));
    assert.ok(!JSON.stringify(messages).includes(privateSummary));
  }
  assert.deepEqual(noticePhases(retryInput), []);
}

test('same-item handoff keeps private results when a new Root dispatch reuses a private call ID',
  () => verifyContextHandoff('disabled', 'reused-id'));
test('Supervisor reuses main compaction after a context-heavy handoff',
  () => verifyContextHandoff('fresh-history'));

test('Supervisor preserves the existing summary when a context-heavy handoff has no new history to compact',
  () => verifyContextHandoff('retained-history'));
test('over-budget Worker history is summarized alongside the public receipt only on re-delegation',
  () => verifyContextHandoff('disabled', 'over-budget'));

test('a single oversized tool result survives a missed handoff and stays private to its work item', async () => {
  const padding = 'raw diagnostics '.repeat(4_000);
  const fresh = 'New private observation.';
  const executed: string[] = [];
  const registry = probeRegistry(() => {
    executed.push('probe');
    return padding + privateEvidence + padding;
  }, {
    tool: tool(() => { executed.push('verify'); return fresh; }, {
      name: 'verify', description: 'Check for changes.', schema: z.object({}),
    }),
    review: ReviewPolicies.required({ authorization: 'exact' }),
  });
  const task = { capability: 'general', objective: 'Inspect the repository.' };
  const supervisor = new ScriptedModel([
    call('update_plan', { add: [task, { ...task, objective: 'Inspect another project.' }] }, 'plan'),
    call('delegate_capability', { briefing: 'Inspect.' }, 'inspect'),
    call('delegate_capability', { briefing: 'Continue and check for changes.' }, 'continue'),
    call('delegate_capability', { item: 1, briefing: 'Inspect the other project.' }, 'other'),
    new AIMessage('Both inspected.'),
    call('delegate_capability', { briefing: 'Report the findings.' }, 'report'),
    new AIMessage('Done.'),
  ]);
  const executor = new ContextBudgetExecutor([
    call('probe', {}, 'large'), call('verify', {}, 'delta'), new AIMessage('Changes inspected.'),
    new AIMessage('Other project inspected.'), new AIMessage('Report complete.'),
  ]);
  const entry = new ScriptedModel([
    call('plan_request', { goal: task.objective }, 'entry'), call('continue', {}, 'follow-up'),
  ]);
  const config = {
    models: { act: supervisor, answer: entry, subagent: executor },
    checkpoint: new MemorySaver(), subagentContextWindowTokens: 12_000, subagentGenerationReserveTokens: 2_000,
  };
  const graph = createOrchestratorGraph(config);
  const options = { configurable: { thread_id: 'missed-handoff', registry,
    reviewCapabilities: { humanReview: true, sessionAuthorization: false },
    globalReviewPolicy: { mode: 'require_authorization' },
  } };
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    ...options, interruptBefore: ['capability'],
  });
  assert.deepEqual(await streamHandoffEvents(graph, options), []);
  const partial = await graph.getState(options);
  const [first] = readCapabilityExecutions(partial.values.messages);
  assert.equal(first.result.status, 'stopped');
  assert.equal(first.result.delivery, null);
  assert.deepEqual(executed, ['probe']);
  assert.equal(executor.inputs.length, 1);
  assert.equal(executor.summaries.length, 0);

  await graph.invoke(null, options);
  const review = readPendingInterrupt(await graph.getState(options));
  assert.ok(review);
  assert.deepEqual(executed, ['probe']);
  const summaryCalls = executor.summaries.length;
  assert.ok(executor.summaries.flat().some(message => message.text.includes(privateEvidence)));
  assert.ok(executor.summaries.every(input => countTokensApproximately(input) < 10_000));

  const restored = createOrchestratorGraph(config);
  await restored.invoke(buildReviewCommand(review, {
    interruptId: review.interruptId, value: { decisions: [{ reviewId: review.payload.reviews[0].id, selectedOptionId: 'approve' }] },
  }), options);
  const output = await restored.invoke(buildOrchestratorRunInput([new HumanMessage('Continue.')]), options);
  assert.ok(output.workQueue);
  const [a, b] = output.workQueue.items;
  assert.deepEqual(readCapabilityExecutions(output.messages).map(e => e.execution.workItemId), [a.id, a.id, b.id, a.id]);
  assert.deepEqual(executed, ['probe', 'verify']);
  assert.equal(executor.inputs.length, 5);
  assert.equal(executor.summaries.length, summaryCalls, 'approval and the next run reuse the saved summary');
  assert.equal(readMessagesTokenUsage(output.messages)?.totalTokens, 22 * summaryCalls, 'summary cost is counted once');
  const [, beforeApproval, afterApproval, other, report] = executor.inputs;
  for (const input of [beforeApproval, afterApproval, report]) {
    const summaries = input.filter(message => message.text.includes(privateSummary));
    assert.equal(summaries.length, 1);
    assert.ok(input.indexOf(summaries[0]) < input.findIndex(isDelegationBriefingMessage));
    assert.ok(!input.some(message => message.text.includes(padding) || message.text.includes(privateEvidence)));
    assert.deepEqual(noticePhases(input), []);
    const delta = input.filter(m => ToolMessage.isInstance(m) && m.text === fresh);
    assert.equal(delta.length, input === beforeApproval ? 0 : 1);
  }
  for (const messages of [output.messages, ...entry.inputs, ...supervisor.inputs, other]) {
    const json = JSON.stringify(messages);
    assert.ok(![privateSummary, privateEvidence, fresh].some(content => json.includes(content)));
  }
});
