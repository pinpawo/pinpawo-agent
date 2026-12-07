import { createContextCompactionMessage } from '../contextCompaction';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, RemoveMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { MemorySaver } from '@langchain/langgraph';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { defineInstructionDocument } from '../../../types/capability';
import { defineToolkit } from '../../../types/toolkit';
import { SUBAGENT_BUDGET_HANDOFF_EVENT } from '../../../subagent/createSubagent';
import { queryAgentMessages } from '../../messages';
import { readCapabilityExecutionRecord, readCapabilityExecutions } from '../executionMessages';
import { compileAgentRegistry } from '../registry';
import { createOrchestratorGraph } from '../runtime/graph';
import { buildOrchestratorRunInput } from '../state';
import { workItemId } from './controlContext';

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
    if (!message) throw new Error('Unexpected Supervisor invocation');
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
  const item = { ...task, id: workItemId(input.runId, 'plan') };
  const first = { briefing: 'Inspect the repository.' };
  const second = { briefing: 'Finish verification.' };
  const supervisor = new ScriptedModel([
    call('submit_work', { source: 'plan', tasks: [task] }, 'plan'),
    call('delegate_capability', first, 'first'),
    call('review_current', { completed: false, reason: 'Verification remains.' }, 'retry'),
    call('delegate_capability', second, 'second'),
    call('review_current', { completed: true, reason: 'Verified.' }, 'accept'),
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
  assert.deepEqual(before.values.runPendingDelegation, {
    runId: input.runId, taskId: input.taskId, toolCallId: 'first', item, briefing: first.briefing, goal, origin: { source: 'plan' },
  });
  const run = await graph.streamEvents(null, { ...options, version: 'v3', interruptBefore: ['runSupervisor'] });
  const events: Array<{ name?: unknown; data?: unknown }> = [];
  for await (const event of run) {
    if (event.method === 'custom') events.push(event.params.data as { name?: unknown; data?: unknown });
  }
  await run.output;
  const partial = await graph.getState(options);
  assert.equal(partial.values.runPendingDelegation, null);
  assert.equal(partial.values.runSupervisorState.plan[0].status, 'pending');
  assert.equal(partial.values.runSupervisorState.plan[0].id, before.values.runSupervisorState.plan[0].id);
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
  const handoffEvents = events.filter(event => event.name === SUBAGENT_BUDGET_HANDOFF_EVENT).map(event => event.data);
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
  assert.equal(executions[0].metadata.taskId, executions[1].metadata.taskId);
  assert.equal(executions[0].execution.workItemId, output.runSupervisorState.plan[0].id);
  assert.equal(executions[1].execution.workItemId, executions[0].execution.workItemId);
  assert.deepEqual(executions.map(({ call }) => [call.id, call.args]), [['first', first], ['second', second]]);
  assert.notEqual(executions[0].execution.delegationId, executions[1].execution.delegationId);
  assert.equal(output.runSupervisorState.plan[0].status, 'completed');
  assert.equal(executor.inputs.length, 101);
  const prior = executor.inputs[100].find(message => ToolMessage.isInstance(message) && message.name === 'delegate_capability') as ToolMessage | undefined;
  assert.ok(prior);
  assert.equal(JSON.parse(prior.text).delivery.text, firstResult[0].result.delivery?.text);
  const resultMessages = output.messages.filter((message: BaseMessage) => ToolMessage.isInstance(message) && message.name === 'delegate_capability') as ToolMessage[];
  assert.deepEqual(resultMessages.map(message => message.status), ['success', 'success']);
  assert.deepEqual(resultMessages.map(message => readCapabilityExecutionRecord(message)?.goal), [goal, goal]);
});

class ContextBudgetExecutor extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  readonly toolChoices: unknown[] = [];
  private boundToolChoice: unknown;
  constructor(private readonly firstInputTokens: number) { super({}); }
  _llmType() { return 'context-budget-handoff-executor'; }
  bindTools(_tools: unknown[], options?: Record<string, unknown>) {
    this.boundToolChoice = options?.tool_choice;
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push([...messages]);
    this.toolChoices.push(this.boundToolChoice);
    const turn = this.inputs.length;
    let message: AIMessage;
    if (turn === 1) {
      message = call('probe', {}, 'context-probe');
      message.usage_metadata = { input_tokens: this.firstInputTokens, output_tokens: 10, total_tokens: this.firstInputTokens + 10 };
    } else if (turn === 2) {
      const notice = messages.find(message => ToolMessage.isInstance(message)
        && message.name === 'runtime_budget_status');
      assert.ok(notice, 'the next call receives a context handoff notice instead of a summary request');
      message = new AIMessage('Inspection partially complete; verification remains.');
    } else {
      assert.equal(turn, 3, 'continuation needs one final model call and no separate summarizer');
      message = new AIMessage('Verification complete.');
    }
    return { generations: [{ message, text: message.text }] };
  }
}

const privateEvidence = 'Observed private probe evidence.';

async function verifyContextHandoff(mode: 'disabled' | 'fresh-history' | 'retained-history',
  privateContext: 'available' | 'missing' | 'incomplete' | 'over-budget' = 'available') {
  const compact = mode !== 'disabled';
  const useSmallerWindowOnRetry = privateContext === 'over-budget';
  const probeEvidence = useSmallerWindowOnRetry ? privateEvidence.repeat(2_000) : privateEvidence;
  let probes = 0;
  const toolkit = defineToolkit({
    name: 'context_probe_toolkit', description: 'Inspect evidence.',
    tools: [{ tool: tool(() => { probes += 1; return probeEvidence; }, {
      name: 'probe', description: 'Inspect evidence.', schema: z.object({}),
    }) }],
  });
  const registry = compileAgentRegistry({ toolkits: [toolkit], capabilities: [{
    name: 'general', description: 'Inspect evidence.', uses: ['context_probe_toolkit'],
    instructions: defineInstructionDocument({ content: 'Inspect and report evidence.' }),
  }] });
  const task = { capability: 'general', objective: 'Inspect the repository.' };
  const history = mode === 'fresh-history'
    ? Array.from({ length: 14 }, () => new HumanMessage('Prior transcript history.'))
    : mode === 'retained-history' ? [createContextCompactionMessage('Durable facts from a prior round.', 30)] : [];
  const input = buildOrchestratorRunInput([...history, new HumanMessage(task.objective)]);
  const supervisor = new ScriptedModel([
    call('submit_work', { source: 'plan', tasks: [task] }, 'context-plan'),
    call('delegate_capability', { briefing: 'Inspect the repository.' }, 'context-first'),
    call('review_current', { completed: false, reason: 'Verification remains.' }, 'context-retry'),
    call('delegate_capability', { briefing: 'Reuse the inspection and finish verification.' }, 'context-second'),
    call('review_current', { completed: true, reason: 'Verified.' }, 'context-accept'),
    new AIMessage('Done.'),
  ]);
  const executor = new ContextBudgetExecutor(useSmallerWindowOnRetry ? 77_000 : 11_000);
  const observe = new ScriptedModel(mode === 'fresh-history' ? [new AIMessage('Historical context summarized.')] : []);
  const checkpoint = new MemorySaver();
  const workerNamespaces = new Set<string>();
  const put = checkpoint.put.bind(checkpoint);
  checkpoint.put = (config, ...args) => {
    const namespace = config.configurable?.checkpoint_ns;
    if (typeof namespace === 'string' && namespace.startsWith('capability:')) workerNamespaces.add(namespace);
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
  const run = await graph.streamEvents(null, { ...options, version: 'v3', interruptBefore: ['runSupervisor'] });
  const events: Array<{ name?: unknown; data?: unknown }> = [];
  for await (const event of run) {
    if (event.method === 'custom') events.push(event.params.data as { name?: unknown; data?: unknown });
  }
  await run.output;
  const partial = await graph.getState(options);
  const firstResult = readCapabilityExecutions(partial.values.messages);
  assert.equal(partial.values.runSupervisorState.plan[0].status, 'pending');
  assert.equal(partial.values.runSupervisorState.plan[0].id, before.values.runSupervisorState.plan[0].id);
  assert.equal(firstResult.length, 1);
  assert.equal(firstResult[0].result.status, 'returned');
  assert.equal(firstResult[0].result.delivery?.text, 'Inspection partially complete; verification remains.');
  assert.equal(probes, 1);
  assert.equal(executor.inputs.length, 2, 'handoff is generated by the normal model call, without a summarizer');
  assert.equal(executor.toolChoices[1], 'none');
  const noticeIndex = executor.inputs[1].findIndex(message => ToolMessage.isInstance(message)
    && message.name === 'runtime_budget_status');
  assert.ok(noticeIndex > 0);
  const notice = executor.inputs[1][noticeIndex] as ToolMessage;
  const noticeCall = executor.inputs[1][noticeIndex - 1] as AIMessage;
  assert.ok(AIMessage.isInstance(noticeCall));
  assert.equal(noticeCall.tool_calls?.[0].id, notice.tool_call_id);
  const noticeData = JSON.parse(notice.text);
  assert.equal(noticeData.phase, 'finalize');
  assert.equal(noticeData.reason, 'context_window');
  assert.equal(noticeData.iteration, 2);
  const handoffEvents = events.filter(event => event.name === SUBAGENT_BUDGET_HANDOFF_EVENT)
    .map(event => event.data as { reason: string; phase: string });
  assert.equal(handoffEvents.length, 1);
  assert.equal(handoffEvents[0].reason, 'context_window');
  assert.equal(handoffEvents[0].phase, 'finalize');

  const scope = firstResult[0].result.delivery?.scope;
  assert.ok(scope);
  const savedWorkerMessages = queryAgentMessages(partial.values.messages).delegation(scope).select().messages;
  const savedProbe = savedWorkerMessages.find(message => ToolMessage.isInstance(message) && message.name === 'probe');
  assert.ok(ToolMessage.isInstance(savedProbe));
  assert.equal(savedProbe.text, probeEvidence);
  assert.ok(savedWorkerMessages.some(message => AIMessage.isInstance(message)
    && message.tool_calls?.some(call => call.id === savedProbe.tool_call_id && call.name === 'probe')));
  assert.ok(JSON.stringify(partial.values.messages).includes(privateEvidence));
  if (privateContext === 'missing' || privateContext === 'incomplete') {
    const removed = privateContext === 'missing' ? savedWorkerMessages : [savedProbe];
    await graph.updateState(options, { messages: removed.map(({ id }) => {
      assert.ok(id);
      return new RemoveMessage({ id });
    }) }, 'delegationBoundary');
  }

  const priorWorkerNamespaces = new Set(workerNamespaces);
  assert.ok(priorWorkerNamespaces.size > 0, 'the first Worker wrote a native checkpoint');
  let previousWorkerReads = 0;
  const read = checkpoint.getTuple.bind(checkpoint);
  checkpoint.getTuple = async config => {
    const namespace = config.configurable?.checkpoint_ns;
    if (typeof namespace === 'string' && priorWorkerNamespaces.has(namespace)) {
      previousWorkerReads++;
      return undefined;
    }
    return read(config);
  };
  const retryGraph = useSmallerWindowOnRetry
    ? createOrchestratorGraph({ ...graphConfig, subagentContextWindowTokens: 12_000 }) : graph;
  const output = await retryGraph.invoke(null, options);
  assert.equal(previousWorkerReads, 0);
  const executions = readCapabilityExecutions(output.messages);
  assert.equal(executions.length, 2);
  assert.deepEqual(executions.map(({ result }) => result.status), ['returned', 'returned']);
  assert.equal(executions[0].metadata.taskId, executions[1].metadata.taskId);
  assert.equal(executions[0].execution.workItemId, output.runSupervisorState.plan[0].id);
  assert.equal(executions[1].execution.workItemId, executions[0].execution.workItemId);
  assert.notEqual(executions[0].execution.delegationId, executions[1].execution.delegationId);
  assert.equal(output.runSupervisorState.plan[0].status, 'completed');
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
  if (privateContext === 'available') {
    assert.ok(ToolMessage.isInstance(priorProbe));
    assert.equal(priorProbe.text, privateEvidence);
    assert.equal(retryInput.filter(message => AIMessage.isInstance(message)
      && message.tool_calls?.some(call => call.id === priorProbe.tool_call_id && call.name === 'probe')).length, 1);
  } else {
    assert.equal(priorProbe, undefined);
    assert.ok(!retryInput.some(message => AIMessage.isInstance(message) && message.tool_calls?.some(call => call.name === 'probe')));
    assert.ok(!retryInput.some(message => message.text.includes(privateEvidence)));
  }
  const publicHistories = [partial.values.messages, output.messages]
    .map(messages => queryAgentMessages(messages).main().select().messages);
  for (const messages of [...publicHistories, ...supervisor.inputs]) {
    assert.ok(!JSON.stringify(messages).includes(privateEvidence));
  }
  assert.deepEqual(noticePhases(retryInput), []);
  assert.ok(executor.inputs.flat().every(message => message.additional_kwargs.lc_source !== 'summarization'));
}

test('context handoff uses Supervisor review and a fresh delegation for the same pending plan item',
  () => verifyContextHandoff('disabled'));
test('Supervisor reuses main compaction after a context-heavy handoff',
  () => verifyContextHandoff('fresh-history'));

test('Supervisor preserves the existing summary when a context-heavy handoff has no new history to compact',
  () => verifyContextHandoff('retained-history'));
for (const privateContext of ['missing', 'incomplete', 'over-budget'] as const) {
  test(`${privateContext} Worker history leaves the public receipt available to the next attempt`,
    () => verifyContextHandoff('disabled', privateContext));
}
