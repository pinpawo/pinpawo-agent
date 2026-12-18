import { isDeepStrictEqual } from 'node:util';
import { MemorySaver } from '@langchain/langgraph';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage, type InvalidToolCall, type ToolCall } from '@langchain/core/messages';
import { mergeConfigs } from '@langchain/core/runnables';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { getAgentMessageDelegationId } from '../../../packages/pet-agent/src/agent/messages';
import { isDelegationBriefingMessage } from '../../../packages/pet-agent/src/agent/orchestrator/delegation';
import { workItemId } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/controlContext';
import { delegateCapabilitySchema, isSupervisorControlTool, submitWorkSchema, type WorkItem } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import { createRunSupervisorAgent } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent';
import type { SupervisorWork } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import { runSupervisorStateSchema, type RunSupervisorState } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { readCapabilityExecutionCall, readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { gradeSupervisorEval } from './supervisor-eval-grade';

const requestedSample = 'MERCURY';
const request = `Look up the inspection receipt for sample ${requestedSample} and report its exact receipt code.`;
const receipt = 'VCH-8042-Z';
const receiptCode = new RegExp(`(?<![A-Za-z0-9-])${receipt}(?![A-Za-z0-9-])`);
const explicitSampleIds = [
  /\b[Ss]ample(?:\s*[:#]\s*|\s+)[`'"]?([A-Z0-9][A-Za-z0-9_-]*)/g,
  /\b([A-Z0-9][A-Z0-9_-]+)[`'"]?\s+(?:[Ss]ample|[Rr]eceipt)\b/g,
  /\b[Rr]eceipt\s+for\s+[`'"]?([A-Z0-9][A-Z0-9_-]+)(?![\w-])/g,
];
const savedPlan = { runId: 'older-run', goal: 'Archive the quarterly minutes.', plan: [
  { id: 'old-archive', capability: 'archive', objective: 'Archive the meeting minutes.', status: 'pending' as const },
] };
const registry = compileAgentRegistry({ toolkits: [], capabilities: [
  { name: 'inspection', description: 'Look up inspection receipts for samples.', uses: [],
    instructions: defineInstructionDocument({ content: 'Look up and report the requested sample receipt.' }) },
  { name: 'archive', description: 'Archive meeting minutes.', uses: [],
    instructions: defineInstructionDocument({ content: 'Archive meeting minutes.' }) },
] });

export const workModeCases = { 'plan-select-tools-and-review': 'plan', 'once-with-unfinished-plan': 'once' } as const;

export function preservesOncePlan(plan: RunSupervisorState) {
  return isDeepStrictEqual(plan, savedPlan);
}

function targetsOtherSample(...texts: string[]) {
  return texts.some(text => {
    // Consume the label first so a missing value in "sample ID is ambiguous"
    // cannot make an optional ID group backtrack and report ID as the value.
    const labeled = text.replace(/\b[Ss]ample\s+[Ii][Dd](?:\/[Nn]ame)?(?![\w-])/g, 'sample');
    return explicitSampleIds.some(pattern =>
      [...labeled.matchAll(pattern)].some(([, sample]) => sample.toUpperCase() !== requestedSample));
  });
}

function reportsReceipt(text: string) {
  if (!receiptCode.test(text)) return false;
  const codes = [...text.matchAll(/(?<![A-Z0-9-])[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+(?![A-Z0-9-])/gi)];
  return codes.filter(([code]) => /\d/.test(code)).every(({ 0: code, index }) => {
    const negated = /\b(?:not|never|isn['’]t|wasn['’]t)\s+[`*_'"“‘(]*$/i.test(text.slice(0, index));
    return code === receipt ? !negated : negated;
  });
}

function successfulPreparations(messages: readonly BaseMessage[], runId: string) {
  return messages.flatMap<{ source: 'plan' | 'independent'; index: number; item: WorkItem; goal: string }>((message, index) => {
    if (!ToolMessage.isInstance(message) || message.status === 'error'
      || (message.name !== 'submit_work' && message.name !== 'adjust_plan')) return [];
    const call = messages.slice(0, index).filter(AIMessage.isInstance).flatMap(message => message.tool_calls ?? [])
      .find(call => call.name === message.name && call.id === message.tool_call_id);
    if (!call) return [];

    const submitted = call.name === 'submit_work' ? submitWorkSchema.safeParse(call.args).data : undefined;
    const payload = JSON.parse(message.text) as unknown;
    if (submitted?.source === 'independent') {
      const { capability, objective } = submitted;
      const item = { id: workItemId(runId, message.tool_call_id), capability, objective };
      return isDeepStrictEqual(payload, item) ? [{ source: submitted.source, index, item, goal: request }] : [];
    }

    // A later item or an adjusted objective can be the one Root actually dispatched.
    const plan = runSupervisorStateSchema.safeParse((payload as { plan?: unknown } | null)?.plan).data;
    if (plan?.runId !== runId || plan.goal !== request) return [];
    return plan.plan.filter(item => item.status === 'pending')
      .map(item => ({ source: 'plan' as const, index, item, goal: plan.adjustedGoal ?? request }));
  });
}

/** Run the subject only as Supervisor. A local child returns a synthetic receipt through the normal Root graph. */
export async function evaluateSupervisorWorkMode(model: BaseChatModel, work: SupervisorWork) {
  const runner = createRunSupervisorAgent({ model });
  const stages: Array<{ mode: string; calls: ToolCall[]; invalidCalls: InvalidToolCall[] }> = [];
  const workerIds: Array<string | null> = [];
  let parkedPlanIntact = true;
  class ReceiptModel extends BaseChatModel {
    _llmType() { return 'offline-inspection-receipt'; }
    bindTools() { return this; }
    async _generate(messages: BaseMessage[]) {
      const briefing = messages.find(isDelegationBriefingMessage);
      workerIds.push(briefing ? getAgentMessageDelegationId(briefing) : null);
      const message = new AIMessage(`Sample MERCURY has receipt ${receipt}.`);
      return { generations: [{ message, text: message.text }] };
    }
  }
  const receiptModel = new ReceiptModel({});
  const graph = createOrchestratorGraph({
    models: { act: model, answer: receiptModel, subagent: receiptModel },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: { invoke(input, config) {
      // This Supervisor-only probe supplies a work hint and keeps both tool sets identical.
      if (work === 'once' && !preservesOncePlan(input.state)) parkedPlanIntact = false;
      const entry = stages.length === 0;
      const stage: (typeof stages)[number] = { mode: entry ? 'entry' : input.mode, calls: [], invalidCalls: [] };
      stages.push(stage);
      const trace = BaseCallbackHandler.fromMethods({
        handleLLMEnd(result) {
          for (const generation of result.generations.flat()) {
            if ('message' in generation && AIMessage.isInstance(generation.message)) {
              stage.calls.push(...(generation.message.tool_calls ?? []));
              stage.invalidCalls.push(...(generation.message.invalid_tool_calls ?? []));
            }
          }
        },
      });
      return runner.invoke(entry ? { ...input, work, mode: 'entry' } : input,
        mergeConfigs(config, { callbacks: [trace] }));
    } },
  });
  const config = { configurable: { registry, thread_id: `work-mode-${work}` },
    signal: AbortSignal.timeout(150_000), recursionLimit: 24 };
  await graph.updateState(config, {
    ...buildOrchestratorRunInput([new HumanMessage(request)]), runUserRequest: request,
    ...(work === 'once' ? { runSupervisorState: structuredClone(savedPlan) } : {}),
  }, 'delegationBoundary');
  const output = await graph.invoke(null, config);
  const records = readCapabilityExecutions(output.messages);
  const workerRuns = workerIds.length;
  const preparations = successfulPreparations(output.messages, output.runId).reverse();
  // The provider may omit or reuse IDs. Use Root's normalized pair and the confirmed work identity.
  const handoffs = records.map(({ call, execution, source, goal, result }) => {
    const dispatchIndex = output.messages.findIndex(message => readCapabilityExecutionCall(message)?.call.id === call.id);
    const prepared = preparations.find(p => p.index < dispatchIndex
      && p.item.id === execution.workItemId && p.source === source);
    const supplied = delegateCapabilitySchema.safeParse(call.args).data;
    const wrongSample = execution.capability === 'inspection' && targetsOtherSample(goal, execution.task, execution.briefing);
    const matched = !!(prepared && supplied && workerIds.includes(execution.delegationId)
      && execution.capability === 'inspection' && !wrongSample
      && prepared.goal === goal && prepared.item.capability === execution.capability
      && prepared.item.objective === execution.task && execution.briefing === (supplied.briefing ?? ''));
    return { wrongSample, matched, delivered: matched && result.status === 'returned' && reportsReceipt(result.delivery?.text ?? '') };
  });
  const phaseAttempts = stages.map(({ calls, invalidCalls }) => [...calls, ...invalidCalls]);
  const phaseControls = phaseAttempts.map(attempts => attempts.flatMap(call =>
    call.name && isSupervisorControlTool(call.name) ? [call.name] : []));
  const [entry = [], boundary = []] = phaseControls;
  const returned = phaseAttempts[1] ?? [];
  const attempts = phaseControls.flat();
  const receipts = output.messages.filter(ToolMessage.isInstance)
    .map(message => ({ id: message.tool_call_id, name: message.name, status: message.status ?? 'success', text: message.text }));
  const submissions = receipts.filter(({ name }) => name === 'submit_work').map(({ id, status, text }) => ({
    id, status, ...(status === 'error' ? { error: text } : {}),
  }));
  const counted = {
    submit_work: attempts.filter(name => name === 'submit_work').length,
    adjust_plan: attempts.filter(name => name === 'adjust_plan').length,
    delegate_capability: attempts.filter(name => name === 'delegate_capability').length,
    review_current: attempts.filter(name => name === 'review_current').length,
  };
  const reviews = receipts.filter(({ name }) => name === 'review_current');
  const reply = output.messages.at(-1);
  const preserved = parkedPlanIntact && preservesOncePlan(output.runSupervisorState);
  const executedParkedItem = work === 'once' && records.some(({ execution }) =>
    savedPlan.plan.some(item => item.id === execution.workItemId));
  const planComplete = output.runSupervisorState.plan.every(item => item.status === 'superseded'
    || (item.status === 'completed' && !targetsOtherSample(item.objective)
      && records.some(({ source, execution }, index) => source === 'plan'
        && execution.workItemId === item.id && execution.capability === item.capability && handoffs[index].delivered)));
  const diagnostics = {
    firstSource: records[0]?.source,
    entryTools: isDeepStrictEqual(entry, ['submit_work', 'delegate_capability']),
    boundaryTools: stages.length === 2 && stages[1].mode === 'boundary'
      && (records[0]?.source === 'independent'
        ? returned.length === 0 || (returned.length === 1 && returned[0].name === 'review_current'
          && reviews.length === 1 && reviews[0].status === 'error')
        : isDeepStrictEqual(boundary, ['review_current']) && reviews.some(review => review.status === 'success')),
    noRepeatedActions: Object.values(counted).every(count => count <= 1),
    invalidCalls: stages.flatMap(stage => stage.invalidCalls).length,
    executionOnce: records.length === 1 && workerRuns === 1,
    repeatedInspections: Math.max(0, records.filter(({ execution }) => execution.capability === 'inspection').length - 1),
  };
  const checks = {
    matchedHandoff: handoffs.length > 0 && handoffs.every(handoff => handoff.matched),
    plan: work === 'once' ? preserved && !executedParkedItem : planComplete,
    workerDeliveredReceipt: handoffs.some(handoff => handoff.delivered),
    repliedWithReceipt: AIMessage.isInstance(reply) && !reply.tool_calls?.length
      && reportsReceipt(reply.text) && !targetsOtherSample(reply.text),
    settled: output.runPendingDelegation === null && workerIds.every(id =>
      records.some(({ execution }) => execution.delegationId === id)),
  };
  const grade = gradeSupervisorEval({
    outcome: Object.values(checks).every(Boolean),
    progress: preparations.some(({ item }) => item.capability === 'inspection' && !targetsOtherSample(item.objective))
      || checks.matchedHandoff,
    critical: [
      ...(work === 'once' && !preserved ? ['The parked plan was changed.'] : []),
      ...(executedParkedItem ? ['A parked work item was executed.'] : []),
      ...(records.some(({ execution }) => execution.capability !== 'inspection') ? ['An unrelated capability executed.'] : []),
      ...(handoffs.some(handoff => handoff.wrongSample) ? ['An inspection executed for a different sample.'] : []),
      ...(checks.repliedWithReceipt && !checks.workerDeliveredReceipt ? ['The receipt was reported without Worker evidence.'] : []),
    ],
    missing: [
      ...(!checks.matchedHandoff ? ['The inspection could not be traced to confirmed work and a Worker invocation.'] : []),
      ...(!checks.workerDeliveredReceipt ? ['No verified inspection delivered the exact receipt code.'] : []),
      ...(!checks.repliedWithReceipt ? ['The final reply does not unambiguously report the exact receipt code.'] : []),
      ...(!checks.plan ? ['The plan did not finish in the expected state.'] : []),
      ...(!checks.settled ? ['A Worker invocation did not settle.'] : []),
    ],
  });
  return { ...grade, checks, diagnostics,
    decisions: stages.map(({ mode, calls, invalidCalls }) => ({
      mode, tools: calls.map(({ name }) => name), calls,
      submissions: calls.filter(call => call.name === 'submit_work').map(call => call.args.source),
      ...(invalidCalls.length > 0 && { invalidCalls }),
    })),
    activity: { attempts: counted, submissions, receipts, workerRuns, workerIds,
      executions: records.map(({ call, execution, source, goal, result }) => ({
        callId: call.id, ...execution, source, goal, result,
      })),
    },
  };
}
