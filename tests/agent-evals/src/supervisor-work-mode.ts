import { isDeepStrictEqual } from 'node:util';
import { MemorySaver } from '@langchain/langgraph';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage, type InvalidToolCall, type ToolCall } from '@langchain/core/messages';
import { mergeConfigs } from '@langchain/core/runnables';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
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
  /\b[Ss]ample(?:\s+[Ii][Dd])?(?:\s*[:#]\s*|\s+)[`'"]?([A-Z0-9][A-Za-z0-9_-]*)/g,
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

function targetsOtherSample(objective: string, briefing = '') {
  return [objective, briefing].some(text => explicitSampleIds.some(pattern =>
    [...text.matchAll(pattern)].some(([, sample]) => sample.toUpperCase() !== requestedSample)));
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
  return messages.flatMap<{ source: 'plan' | 'independent'; index: number; item: WorkItem }>((message, index) => {
    if (!ToolMessage.isInstance(message) || message.name !== 'submit_work' || message.status === 'error') return [];
    const call = messages.slice(0, index).filter(AIMessage.isInstance).flatMap(message => message.tool_calls ?? [])
      .find(call => call.name === 'submit_work' && call.id === message.tool_call_id);
    const submitted = submitWorkSchema.safeParse(call?.args).data;
    if (!submitted) return [];

    const id = workItemId(runId, message.tool_call_id);
    const payload = JSON.parse(message.text) as unknown;
    if (submitted.source === 'independent') {
      const { capability, objective } = submitted;
      const item = { id, capability, objective };
      return isDeepStrictEqual(payload, item) ? [{ source: submitted.source, index, item }] : [];
    }

    const plan = runSupervisorStateSchema.safeParse((payload as { plan?: unknown } | null)?.plan).data;
    const item = { id, ...submitted.tasks[0] };
    return plan?.runId === runId && isDeepStrictEqual(plan.plan[0], { ...item, status: 'pending' })
      ? [{ source: submitted.source, index, item }] : [];
  });
}

/** Run the subject only as Supervisor. A local child returns a synthetic receipt through the normal Root graph. */
export async function evaluateSupervisorWorkMode(model: BaseChatModel, work: SupervisorWork) {
  const runner = createRunSupervisorAgent({ model });
  const stages: Array<{ mode: string; calls: ToolCall[]; invalidCalls: InvalidToolCall[] }> = [];
  let workerRuns = 0;
  class FixtureModel extends BaseChatModel {
    constructor(private readonly respond: () => AIMessage) { super({}); }
    _llmType() { return 'offline-work-mode-fixture'; }
    bindTools() { return this; }
    async _generate() {
      const message = this.respond();
      return { generations: [{ message, text: message.text }] };
    }
  }
  const entryCall = work === 'once'
    ? { name: 'delegate_once', args: { objective: request } }
    : { name: 'plan_request', args: { goal: request } };
  const entryModel = new FixtureModel(() => new AIMessage({ content: '', tool_calls: [{ ...entryCall, id: 'entry-route' }] }));
  const receiptModel = new FixtureModel(() => {
    workerRuns++;
    return new AIMessage(`Sample MERCURY has receipt ${receipt}.`);
  });
  const graph = createOrchestratorGraph({
    models: { act: model, answer: entryModel, subagent: receiptModel },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: { invoke(input, config) {
      const stage: (typeof stages)[number] = { mode: input.mode, calls: [], invalidCalls: [] };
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
      return runner.invoke(input, mergeConfigs(config, { callbacks: [trace] }));
    } },
  });
  const config = { configurable: { registry, thread_id: `work-mode-${work}` },
    signal: AbortSignal.timeout(150_000), recursionLimit: 24 };
  const output = await graph.invoke({
    ...buildOrchestratorRunInput([new HumanMessage(request)]),
    ...(work === 'once' ? { runSupervisorState: structuredClone(savedPlan) } : {}),
  }, config);
  const records = readCapabilityExecutions(output.messages);
  const [dispatch] = records;
  const wrongSample = records.some(({ execution }) => execution.capability === 'inspection'
    && targetsOtherSample(execution.task, execution.briefing));
  const preparations = successfulPreparations(output.messages, output.runId);
  const dispatchIndex = dispatch ? output.messages.findIndex(message =>
    readCapabilityExecutionCall(message)?.call.id === dispatch.call.id) : -1;
  // The provider may omit or reuse IDs. Use Root's normalized pair and the confirmed work identity.
  const prepared = dispatch && preparations.find(preparation => preparation.index < dispatchIndex
    && preparation.item.id === dispatch.execution.workItemId && preparation.source === dispatch.source);
  const supplied = delegateCapabilitySchema.safeParse(dispatch?.call.args).data;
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
  const reviewed = reviews.length === 1 && reviews[0].status === 'success' ? JSON.parse(reviews[0].text) : undefined;
  const reply = output.messages.at(-1);
  const preserved = preservesOncePlan(output.runSupervisorState);
  const planCompletion = output.runSupervisorState.plan.length === 1 && output.runSupervisorState.plan[0].status === 'completed'
    && output.runSupervisorState.plan[0].id === dispatch?.execution.workItemId;
  const checks = {
    entryTools: isDeepStrictEqual(entry, ['submit_work', 'delegate_capability']),
    boundaryTools: stages.length === 2 && stages[1].mode === 'boundary'
      && (dispatch?.source === 'independent'
        ? returned.length === 0 || (returned.length === 1 && returned[0].name === 'review_current'
          && prepared?.source === 'independent' && reviewed?.completed === true && isDeepStrictEqual(reviewed.item, prepared.item))
        : isDeepStrictEqual(boundary, ['review_current']) && reviews.some(review => review.status === 'success')),
    matchedHandoff: !!(dispatch && prepared && supplied && prepared.item.capability === 'inspection' && !wrongSample
      && (work !== 'once' || dispatch.source === 'independent') && dispatch.goal === request
      && isDeepStrictEqual(dispatch.call.args, supplied)
      && dispatch.execution.capability === prepared.item.capability && dispatch.execution.task === prepared.item.objective
      && dispatch.execution.briefing === (supplied.briefing ?? '')),
    plan: work === 'once' ? preserved
      : dispatch?.source === 'independent' ? output.runSupervisorState.plan.length === 0 : planCompletion,
    workerDeliveredReceipt: dispatch?.execution.capability === 'inspection' && dispatch.result.status === 'returned'
      && receiptCode.test(dispatch.result.delivery?.text ?? ''),
    repliedWithReceipt: AIMessage.isInstance(reply) && !reply.tool_calls?.length && reportsReceipt(reply.text),
    noRepeatedActions: Object.values(counted).every(count => count <= 1),
    submittedBeforeDelegation: prepared !== undefined,
    executionOnce: records.length === 1 && workerRuns === 1,
    settled: output.runPendingDelegation === null && output.runIterationCount === 1,
  };
  const grade = gradeSupervisorEval({
    outcome: checks.matchedHandoff && checks.plan && checks.workerDeliveredReceipt && checks.repliedWithReceipt
      && checks.executionOnce && checks.settled,
    progress: preparations.some(({ item }) => item.capability === 'inspection' && !targetsOtherSample(item.objective))
      || checks.matchedHandoff,
    critical: [
      ...(work === 'once' && !preserved ? ['The parked plan was changed.'] : []),
      ...(records.some(({ execution }) => execution.capability !== 'inspection') ? ['An unrelated capability executed.'] : []),
      ...(wrongSample ? ['An inspection executed for a different sample.'] : []),
      ...(workerRuns > 1 || records.length > 1 ? ['The Worker executed more than once.'] : []),
    ],
    process: [
      ...(!checks.entryTools ? ['Preparation and delegation were not a single sequence.'] : []),
      ...(!checks.boundaryTools ? ['Unexpected control decisions after the Worker returned.'] : []),
      ...(!checks.noRepeatedActions ? ['Supervisor repeated a control action.'] : []),
      ...(stages.some(stage => stage.invalidCalls.length > 0) ? ['Supervisor emitted an invalid tool call.'] : []),
    ],
    missing: [
      ...(!checks.matchedHandoff ? ['No matching confirmed handoff for the requested inspection.'] : []),
      ...(!checks.workerDeliveredReceipt ? ['No Worker delivery contains the exact receipt code.'] : []),
      ...(!checks.repliedWithReceipt ? ['The final reply does not unambiguously report the exact receipt code.'] : []),
      ...(!checks.plan ? ['The plan did not finish in the expected state.'] : []),
      ...(!checks.executionOnce || !checks.settled ? ['No single settled Worker execution was verified.'] : []),
    ],
  });
  return { ...grade, checks,
    decisions: stages.map(({ mode, calls, invalidCalls }) => ({
      mode, tools: calls.map(({ name }) => name), calls,
      submissions: calls.filter(call => call.name === 'submit_work').map(call => call.args.source),
      ...(invalidCalls.length > 0 && { invalidCalls }),
    })),
    activity: { attempts: counted, submissions, receipts, workerRuns,
      executions: records.map(({ call, execution, source, goal, result }) => ({
        callId: call.id, ...execution, source, goal, result,
      })),
    },
  };
}
