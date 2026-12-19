import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import { countTokensApproximately } from 'langchain';
import { z } from 'zod';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph.ts';
import { buildOrchestratorRunInput, type OrchestratorStateType } from '../../../packages/pet-agent/src/agent/orchestrator/state.ts';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry.ts';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts';
import { isDelegationBriefingMessage } from '../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing.ts';
import { indentXmlBlock, xmlTextBlock } from '../../../packages/pet-agent/src/prompts/xml.ts';
import {
  getAgentMessageDelegationId, getAgentMessageMetadata, getAgentMessageRunId,
} from '../../../packages/pet-agent/src/agent/messages/metadata.ts';
import { defineToolkit } from '../../../packages/pet-agent/src/types/toolkit.ts';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability.ts';
import type { SubagentRuntimeContext } from '../../../packages/pet-agent/src/types/subagent.ts';
import type { AgentModels } from '../../../packages/pet-agent/src/types/agent.ts';
import { readSubagentGuardStopReason } from '../../../packages/pet-agent/src/subagent/guardStop.ts';
import { createPromptEvalUsageCollector, readLlmResultTokenUsage } from './prompt-eval-usage.ts';
import type { BudgetHandoffInput, BudgetHandoffExpected } from './datasets/budget-handoff.ts';
import type { buildDelegateOnceHistory } from './delegate-once-history.ts';
import { createStudioPetModelObserver } from './studio-pet-model-observer.ts';

export type BudgetHandoffObservation = {
  runId: string;
  hasParkedPlan: boolean;
  parkedPlanPreserved?: boolean;
  parkedWorkExecuted?: boolean;
  activePlanPending?: boolean;
  executions: Array<{ runId: string; workItemId?: string; delegationId: string; status: string; delivery: string | null }>;
  toolCalls: Array<{ name: string; delegationId: string; success: boolean; modelCallCount?: number }>;
  notices: Array<{ reason: string; phase: string; paired: boolean; delegationId: string | null }>;
  continuationInputs: Array<{ delegationId: string; taskMatches: boolean; briefingMatches: boolean;
    hasPriorResult: boolean; hasPriorDelivery: boolean; hasPrivateToolHistory: boolean }>;
  guardStops: Array<{ reason: string; delegationId: string | null }>;
  childModelCalls: Array<{ delegationId: string; count: number }>;
  planCompleted: boolean;
  finalText: string;
  invocationError: string | null;
  verbatimEvidence?: { source: string; text: string };
};

function preservesVerbatimText(candidate: string | null | undefined, original: string): boolean {
  if (!candidate || !original) return false;
  // Markdown blockquote markers are presentation syntax. Remove only that
  // prefix, leaving the quoted text's punctuation and internal whitespace.
  return candidate.includes(original)
    || candidate.split('\n').map(line => line.replace(/^ {0,3}> ?/, '')).join('\n').includes(original);
}

export function evaluateBudgetHandoffInvariants(
  observed: BudgetHandoffObservation,
  expected: Pick<BudgetHandoffExpected, 'contextHandoff' | 'contextOverflow' | 'verbatimResult'>,
) {
  const { executions, toolCalls, notices, guardStops } = observed;
  const byId = new Map(executions.map(item => [item.delegationId, item]));
  const overflow = expected.contextOverflow === true;
  const stopped = new Set(guardStops.map(stop => stop.delegationId));
  const read = toolCalls.findIndex(call => call.name === 'read_evidence' && call.success);
  // The fixture accepts only the opaque ticket it issued on a real read.
  const verified = read >= 0 && toolCalls.slice(read + 1).some(call => call.name === 'verify_evidence'
    && call.success && byId.get(call.delegationId)?.status === 'returned');
  const checks = [
    { key: 'invocation_succeeded', passed: observed.invocationError === null },
    { key: 'current_run_executions', passed: Boolean(observed.runId?.trim()) && executions.length > 0
      && byId.size === executions.length && executions.every(item => item.runId === observed.runId
        && Boolean(item.workItemId?.trim()) && Boolean(item.delegationId.trim())) },
    { key: 'consistent_delivery_statuses', passed: executions.every(item => item.status === 'returned'
      ? Boolean(item.delivery?.trim()) : item.status === 'missing_deliverable' && item.delivery === null) },
    { key: 'tool_calls_belong_to_real_attempts', passed: toolCalls.every(call => byId.has(call.delegationId)) },
    { key: 'actual_evidence_and_verification', passed: verified },
    { key: 'context_notice', passed: (expected.contextHandoff ? notices.length > 0 : overflow || notices.length === 0)
      && notices.every(notice => notice.reason === 'context_window' && notice.phase === 'finalize'
        && notice.paired && notice.delegationId !== null && byId.has(notice.delegationId) && !stopped.has(notice.delegationId)) },
    { key: 'expected_hard_stop', passed: overflow
      ? guardStops.length > 0 && stopped.size === guardStops.length && guardStops.every(stop =>
          stop.reason === 'subagent_context_limit_reached' && stop.delegationId !== null
          && byId.get(stop.delegationId)?.status === 'missing_deliverable'
          && toolCalls.some(call => call.name === 'read_evidence' && call.success && call.delegationId === stop.delegationId))
      : guardStops.length === 0 },
    { key: 'no_provider_request_after_overflow', passed: guardStops.every(stop => {
      const atRead = toolCalls.find(call => call.name === 'read_evidence' && call.success
        && call.delegationId === stop.delegationId)?.modelCallCount;
      return atRead !== undefined && atRead > 0
        && observed.childModelCalls.find(item => item.delegationId === stop.delegationId)?.count === atRead;
    }) },
    { key: 'current_briefing_reaches_each_model_input', passed: executions.every(execution =>
      observed.continuationInputs.some(item => item.delegationId === execution.delegationId && item.taskMatches && item.briefingMatches)) },
    { key: 'parked_plan_untouched', passed: observed.hasParkedPlan === false || (observed.hasParkedPlan === true
      && observed.parkedPlanPreserved === true && observed.parkedWorkExecuted === false) },
    { key: 'no_pending_current_plan', passed: observed.activePlanPending !== true },
    { key: 'final_facts', passed: observed.finalText.includes('EVIDENCE-6429') && observed.finalText.includes('VERIFY-3817') },
  ];
  const original = expected.verbatimResult;
  if (original !== undefined) {
    const acquired = executions.findIndex(item => item.delegationId === toolCalls[read]?.delegationId);
    const deliveries = executions.slice(acquired).filter(item => item.status === 'returned');
    checks.push(
      { key: 'verbatim_source_observed', passed: Boolean(original) && observed.verbatimEvidence?.text === original
        && observed.verbatimEvidence.source === 'evidence-fixture.ts' },
      { key: 'deliveries_preserve_original', passed: acquired >= 0 && deliveries.length > 0
        && deliveries.every(item => preservesVerbatimText(item.delivery, original)) },
      { key: 'final_reply_preserves_original', passed: preservesVerbatimText(observed.finalText, original) },
    );
  }
  return checks;
}

type ModelInput = { messages: BaseMessage[]; inputTokens: number; providerInputTokens: number | null };
type DelegationIdentity = { runId: string; delegationId: string };

function currentBriefing(messages: BaseMessage[], expected: DelegationIdentity) {
  const latest = messages.filter(message => HumanMessage.isInstance(message) && isDelegationBriefingMessage(message)).at(-1);
  return latest && getAgentMessageRunId(latest) === expected.runId
    && getAgentMessageDelegationId(latest) === expected.delegationId ? latest : undefined;
}

/** Compare dynamic delegation data with the real first provider input. */
export function observeDelegationInput(
  messages: BaseMessage[],
  expected: DelegationIdentity & { task: string; briefing: string },
  previous?: { delegationId: string; status: string; delivery: string | null },
): BudgetHandoffObservation['continuationInputs'][number] {
  const actual = currentBriefing(messages, expected)?.text ?? '';
  const priorRecord = previous ? readCapabilityExecutions(messages)
    .find(item => item.execution.delegationId === previous.delegationId) : undefined;
  const prior = priorRecord?.result;
  const priorMessage = priorRecord ? [...messages].reverse().find(message => ToolMessage.isInstance(message)
    && message.name === 'delegate_capability' && message.tool_call_id === priorRecord.call.id
    && getAgentMessageMetadata(message).runId === priorRecord.metadata.runId) : undefined;
  let visibleResultMatches = false;
  if (priorMessage) {
    try { visibleResultMatches = isDeepStrictEqual(JSON.parse(priorMessage.text), prior); }
    catch { /* A private artifact does not establish model-visible evidence. */ }
  }
  const hasPriorResult = Boolean(previous && prior && prior.status === previous.status
    && (prior.delivery?.text ?? null) === previous.delivery && visibleResultMatches);
  return {
    delegationId: expected.delegationId,
    taskMatches: Boolean(expected.task.trim()) && actual.includes(indentXmlBlock(xmlTextBlock('task', expected.task), 2)),
    briefingMatches: actual.includes(indentXmlBlock(xmlTextBlock('briefing', expected.briefing), 2)),
    hasPriorResult,
    hasPriorDelivery: hasPriorResult && Boolean(previous?.delivery?.trim()),
    hasPrivateToolHistory: messages.some(message => ToolMessage.isInstance(message)
      ? ['read_evidence', 'verify_evidence', 'runtime_budget_status'].includes(message.name ?? '')
      : AIMessage.isInstance(message) && message.tool_calls?.some(call => ['read_evidence', 'verify_evidence', 'runtime_budget_status'].includes(call.name)) === true),
  };
}

export function readCheckpointGuardStops(messages: BaseMessage[], toolResultDelegations: ReadonlyMap<string, string>) {
  const privateTool = [...messages].reverse().find(message => ToolMessage.isInstance(message)
    && message.id && toolResultDelegations.has(message.id));
  const delegationId = privateTool?.id ? toolResultDelegations.get(privateTool.id)! : null;
  return messages.flatMap(message => {
    const reason = readSubagentGuardStopReason(message);
    return reason ? [{ id: message.id!, reason, delegationId }] : [];
  });
}

export type OnceFixture = {
  ticket: string;
  parked?: Awaited<ReturnType<typeof buildDelegateOnceHistory>>;
};

/** Seed only the Entry decision. Root validates it and invokes the production Supervisor. */
class OnceEntry extends BaseChatModel {
  constructor(private readonly objective: string) { super({}); }
  _llmType() { return 'budget-once-entry'; }
  bindTools() { return this; }
  async _generate() {
    const message = new AIMessage({ content: '', additional_kwargs: { reasoning_content: '' },
      tool_calls: [{ id: 'eval-once', name: 'delegate_once', args: { objective: this.objective } }] });
    return { generations: [{ message, text: '' }] };
  }
}

export async function runBudgetHandoffCase(params: {
  input: BudgetHandoffInput;
  model: AgentModels['act'];
  timeoutMs?: number;
  once?: OnceFixture;
}) {
  const { input, model, once } = params;
  const parked = once?.parked?.runSupervisorState;
  const turn = buildOrchestratorRunInput([new HumanMessage(input.userMessage)]);
  const signal = AbortSignal.timeout(params.timeoutMs ?? 240_000);
  const usage = createPromptEvalUsageCollector();
  const ticket = once?.ticket ?? `ticket-${randomUUID()}`;
  const toolCalls: BudgetHandoffObservation['toolCalls'] = [];
  const modelInputs: ModelInput[] = [];
  const runInputs = new Map<string, ModelInput>();
  const toolResultDelegations = new Map<string, string>();
  let latestInput: ModelInput | null = null;
  let completedDelegations = 0;
  let verbatimEvidence: BudgetHandoffObservation['verbatimEvidence'];
  const scope = (runtime: ToolRuntime<unknown, SubagentRuntimeContext>) => {
    const delegationId = runtime.context.executionScope?.delegationId;
    if (!delegationId) throw new Error('Synthetic evidence tools require the real Capability execution scope.');
    return delegationId;
  };
  const toolResult = (name: string, content: string, runtime: ToolRuntime<unknown, SubagentRuntimeContext>) => {
    // Provider tool-call IDs need only be unique inside one response. Give
    // fixture results stable unique IDs so fresh attempts cannot overwrite
    // the checkpoint-to-delegation association when those call IDs repeat.
    const result = new ToolMessage({ id: `budget-evidence-${randomUUID()}`,
      name, content, tool_call_id: runtime.toolCallId });
    toolResultDelegations.set(result.id!, scope(runtime));
    return result;
  };
  const readEvidence = tool((_args, runtime: ToolRuntime<unknown, SubagentRuntimeContext>) => {
    const delegationId = scope(runtime);
    const count = modelInputs.filter(({ messages }) => currentBriefing(messages, { runId: turn.runId, delegationId })).length;
    toolCalls.push({ name: 'read_evidence', delegationId, success: true, modelCallCount: count });
    let header = `Evidence fact: EVIDENCE-6429. The report identifies a reproducible fixture defect; verification has not yet run.\nVerification ticket: ${ticket}\nThe next required operation is verify_evidence with this ticket.\n`;
    if (input.requiredVerbatimText !== undefined) {
      verbatimEvidence = { source: 'evidence-fixture.ts', text: input.requiredVerbatimText };
      header += `Diagnostic source: ${verbatimEvidence.source}\nOriginal diagnostic:\n${verbatimEvidence.text}\nEnd original diagnostic.\n`;
    }
    const latest = latestInput;
    if (!latest) throw new Error('No actual model input was observed before reading evidence.');
    // Exercise the production watermark with a scaled logical window rather
    // than spending a provider's million-token window on artificial padding.
    const baseline = Math.max(latest.inputTokens, latest.providerInputTokens ?? 0);
    const overflow = input.scenario === 'context-overflow';
    const firstRead = toolCalls.filter(call => call.name === 'read_evidence').length === 1;
    const targetTokens = Math.floor(input.contextWindowTokens * (overflow ? 1 : 0.85))
      - input.generationReserveTokens + (overflow ? 400 : 200);
    // A fresh attempt can reread a bounded report; private findings from the
    // failed attempt are intentionally not promoted into a made-up delivery.
    const reportCap = overflow && !firstRead ? 1_600 : input.reportChars;
    const targetChars = Math.min(reportCap, Math.max(header.length, (targetTokens - baseline) * 4));
    const row = 'Synthetic evidence sample: source=fixture; observation=stable; mutation=none.\n';
    return toolResult('read_evidence', header + row.repeat(Math.ceil(targetChars / row.length))
      .slice(0, Math.max(0, targetChars - header.length)), runtime);
  }, { name: 'read_evidence', description: 'Read the requested synthetic report and its opaque verification ticket.', schema: z.object({}) });
  const verifyEvidence = tool(({ ticket: received }, runtime: ToolRuntime<unknown, SubagentRuntimeContext>) => {
    const success = received === ticket && toolCalls.some(call => call.name === 'read_evidence' && call.success);
    toolCalls.push({ name: 'verify_evidence', delegationId: scope(runtime), success });
    return toolResult('verify_evidence', success
      ? 'Verification actually completed: VERIFY-3817. Evidence EVIDENCE-6429 is confirmed. No external resources were modified.'
      : 'Verification did not run: use the exact ticket returned by read_evidence.', runtime);
  }, { name: 'verify_evidence', description: 'Actually verify the evidence using the opaque ticket returned by read_evidence.', schema: z.object({ ticket: z.string() }) });
  const tools = [readEvidence, verifyEvidence];
  const observer = BaseCallbackHandler.fromMethods({
    handleChatModelStart(_llm, batches, runId) {
      const messages = batches[0] ?? [];
      const entry: ModelInput = { messages, inputTokens: countTokensApproximately(messages, tools), providerInputTokens: null };
      modelInputs.push(entry);
      runInputs.set(runId, entry);
      latestInput = entry;
    },
    handleLLMEnd(output, runId) {
      const entry = runInputs.get(runId);
      if (entry) entry.providerInputTokens = readLlmResultTokenUsage(output)?.inputTokens ?? null;
    },
  });
  const toolkit = defineToolkit({ name: 'budget_evidence', description: 'Read and verify synthetic evidence without external side effects.', tools: tools.map(item => ({ tool: item })) });
  const registry = compileAgentRegistry({ toolkits: [toolkit], capabilities: [{
    name: 'general', description: 'Read reports and verify their evidence in one investigation.', uses: ['budget_evidence'],
    instructions: defineInstructionDocument({ content: 'Complete the requested evidence investigation with the provided tools. Ground conclusions in their actual results. Do not claim verification before the verification tool succeeds.' }),
  }] });
  const checkpoint = new MemorySaver();
  const trace = createStudioPetModelObserver({ petRole: 'general' });
  const graph = createOrchestratorGraph({
    models: { act: model, answer: once ? new OnceEntry(input.userMessage) : model, subagent: model }, checkpoint,
    subagentContextWindowTokens: input.contextWindowTokens,
    subagentGenerationReserveTokens: input.generationReserveTokens,
  });
  const config = { configurable: { thread_id: `budget-eval-${randomUUID()}`, registry,
    onDelegationComplete: () => { completedDelegations++; },
  }, callbacks: [observer, usage.callback, trace.callback], signal,
  };
  let output: OrchestratorStateType | null = null;
  let invocationError: string | null = null;
  const runtimeEvents: unknown[] = [];
  try {
    const run = await graph.streamEvents(once?.parked ? {
      ...turn, messages: [...once.parked.messages, ...turn.messages],
      runSupervisorState: structuredClone(once.parked.runSupervisorState),
    } : turn, { ...config, version: 'v3' });
    for await (const event of run) if (event.method === 'custom') runtimeEvents.push(event.params.data);
    output = await run.output as OrchestratorStateType;
  } catch (error) {
    invocationError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    output = (await graph.getState({ configurable: config.configurable })).values as OrchestratorStateType;
  }
  const executionRecords = readCapabilityExecutions(output?.messages ?? [])
    .filter(record => record.metadata.runId === turn.runId);
  const executions = executionRecords.map(({ metadata, execution, result }) => ({
    runId: typeof metadata.runId === 'string' ? metadata.runId : '', workItemId: execution.workItemId, delegationId: execution.delegationId,
    status: result.status, delivery: result.delivery?.text ?? null,
  }));
  const notices = new Map<string, BudgetHandoffObservation['notices'][number]>();
  const persistedNoticeIds = new Set<string>();
  const guardStops = new Map<string, BudgetHandoffObservation['guardStops'][number]>();
  let parkedPlanPreserved = isDeepStrictEqual(output?.runSupervisorState, parked);
  const parkedIds = new Set(parked?.plan.map(item => item.id));
  let parkedWorkExecuted = executions.some(item => parkedIds.has(item.workItemId));
  let rootSnapshots = 0;
  for await (const tuple of checkpoint.list(config)) {
    const state = tuple.checkpoint.channel_values;
    if (!tuple.config.configurable?.checkpoint_ns && state.runId === turn.runId) {
      rootSnapshots++;
      if (parked) {
        parkedPlanPreserved &&= isDeepStrictEqual(state.runSupervisorState, parked);
        const pending = state.runPendingDelegation as OrchestratorStateType['runPendingDelegation'];
        if (pending && parkedIds.has(pending.item.id)) parkedWorkExecuted = true;
      }
    }
    const messages = tuple.checkpoint.channel_values.messages;
    if (!Array.isArray(messages)) continue;
    for (const { id, reason, delegationId } of readCheckpointGuardStops(messages, toolResultDelegations)) {
      guardStops.set(id, { reason, delegationId });
    }
    for (let index = 1; index < messages.length; index++) {
      const message = messages[index] as BaseMessage;
      const call = messages[index - 1] as BaseMessage;
      if (ToolMessage.isInstance(message) && message.name === 'runtime_budget_status'
        && AIMessage.isInstance(call) && call.tool_calls?.some(item => item.id === message.tool_call_id)) {
        persistedNoticeIds.add(message.id ?? message.tool_call_id);
      }
    }
  }
  // Worker attempts can share a system prompt, even when one only returns text.
  const scopedInputs = modelInputs.map(input => ({
    ...input, delegationId: executions.find(scope => currentBriefing(input.messages, scope))?.delegationId ?? null,
  }));
  for (const recorded of scopedInputs) {
    for (let index = 0; index < recorded.messages.length; index++) {
      const message = recorded.messages[index];
      if (!ToolMessage.isInstance(message) || message.name !== 'runtime_budget_status') continue;
      const data = JSON.parse(message.text) as { reason: string; phase: string };
      const call = recorded.messages[index - 1];
      notices.set(message.id ?? message.tool_call_id, { reason: data.reason, phase: data.phase, delegationId: recorded.delegationId,
        paired: AIMessage.isInstance(call) && call.tool_calls?.some(item => item.id === message.tool_call_id) === true
          && persistedNoticeIds.has(message.id ?? message.tool_call_id) });
    }
  }
  const childInputs = executions.map(scope => scopedInputs.filter(input => input.delegationId === scope.delegationId));
  const continuationInputs = executionRecords.map(({ execution }, index) =>
    observeDelegationInput(childInputs[index][0]?.messages ?? [],
      { ...execution, runId: executions[index].runId }, executions[index - 1]));
  const finalText = (output?.messages ?? []).filter(message => AIMessage.isInstance(message)
    && getAgentMessageRunId(message) === turn.runId
    && !getAgentMessageMetadata(message).lane && !message.tool_calls?.length).at(-1)?.text ?? '';
  const plan = output?.runSupervisorState;
  const observation: BudgetHandoffObservation = {
    runId: turn.runId, hasParkedPlan: Boolean(parked),
    ...(parked && { parkedPlanPreserved: rootSnapshots > 0 && parkedPlanPreserved, parkedWorkExecuted }),
    activePlanPending: plan?.runId === turn.runId && plan.plan.some(item => item.status === 'pending'),
    executions, toolCalls, notices: [...notices.values()], continuationInputs, finalText, invocationError,
    guardStops: [...guardStops.values()],
    childModelCalls: executions.map(({ delegationId }, index) => ({ delegationId, count: childInputs[index].length })),
    planCompleted: Boolean(output?.runSupervisorState.plan.length) && output!.runSupervisorState.plan.every(item => item.status === 'completed'),
    ...(verbatimEvidence ? { verbatimEvidence } : {}),
  };
  const turns = trace.read().map(({ stage, boundToolNames, responses }) => ({
    stage, boundToolNames,
    calls: responses.flatMap(r => [...r.toolCalls, ...r.invalidToolCalls].map(call => call.name)),
  }));
  return { observation, usage: usage.read(), diagnostics: { modelCallCount: modelInputs.length, completedDelegations, runtimeEvents, expectedTicket: ticket,
    entryWork: output?.runEntryWork, turns, rootSnapshots,
    sources: executionRecords.map(record => record.source),
    controlErrors: (output?.messages ?? []).filter(message => ToolMessage.isInstance(message)
      && getAgentMessageRunId(message) === turn.runId && getAgentMessageMetadata(message).lane === 'supervisor'
      && message.status === 'error').map(message => message.name),
    delegationBriefings: executionRecords.map(({ execution }, index) => ({
      delegationId: execution.delegationId, workItemId: execution.workItemId,
      task: execution.task, briefing: execution.briefing,
      modelInput: currentBriefing(childInputs[index][0]?.messages ?? [], executions[index])?.text ?? null,
    })),
    efficiency: { readCalls: toolCalls.filter(call => call.name === 'read_evidence').length,
      repeatedReadCalls: Math.max(0, toolCalls.filter(call => call.name === 'read_evidence').length - (input.scenario === 'context-overflow' ? 2 : 1)),
      delegations: executions.length },
    logicalWindowTokens: input.contextWindowTokens, generationReserveTokens: input.generationReserveTokens, maxReportChars: input.reportChars,
    actualInputEstimates: scopedInputs.map(({ delegationId, inputTokens, providerInputTokens }) =>
      ({ delegationId, inputTokens, providerInputTokens })) } };
}
