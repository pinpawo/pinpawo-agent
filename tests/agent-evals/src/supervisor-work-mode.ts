import { MemorySaver } from '@langchain/langgraph';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage, type InvalidToolCall, type ToolCall } from '@langchain/core/messages';
import { mergeConfigs } from '@langchain/core/runnables';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { createEntryGoal, getAgentMessageDelegationId, queryAgentMessages } from '../../../packages/pet-agent/src/agent/messages';
import { isDelegationBriefingMessage } from '../../../packages/pet-agent/src/agent/orchestrator/delegation';
import { createRunSupervisorAgent } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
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
const savedRunId = 'older-run';
const savedPlan = { idPrefix: 'archive', items: [
  { id: 'archive-1', capability: 'archive', objective: 'Archive the meeting minutes.', status: 'pending' as const },
] };
const registry = compileAgentRegistry({ toolkits: [], capabilities: [
  { name: 'inspection', description: 'Look up inspection receipts for samples.', uses: [],
    instructions: defineInstructionDocument({ content: 'Look up and report the requested sample receipt.' }) },
  { name: 'archive', description: 'Archive meeting minutes.', uses: [],
    instructions: defineInstructionDocument({ content: 'Archive meeting minutes.' }) },
] });

export const workModeCases = { 'plan-inspection': 'plan', 'once-with-unfinished-plan': 'once' } as const;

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

/** Run the subject only as Supervisor. A local child returns a synthetic receipt through the normal Root graph. */
export async function evaluateSupervisorWorkMode(model: BaseChatModel, work: 'plan' | 'once') {
  const runner = createRunSupervisorAgent({ model });
  const stages: Array<{ mode: string; calls: ToolCall[]; invalidCalls: InvalidToolCall[] }> = [];
  const workerIds: Array<string | null> = [];
  class Entry extends BaseChatModel {
    _llmType() { return 'scripted-entry'; }
    bindTools() { return this; }
    async _generate() {
      const route = work === 'once'
        ? { name: 'delegate_once', args: { objective: request } }
        : { name: 'plan_request', args: { goal: request } };
      const message = new AIMessage({ content: '', tool_calls: [{ ...route, id: 'route' }] });
      return { generations: [{ message, text: message.text }] };
    }
  }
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
    models: { act: model, answer: new Entry({}), subagent: receiptModel },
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
      return runner.invoke(input,
        mergeConfigs(config, { callbacks: [trace] }));
    } },
  });
  const config = { configurable: { registry, thread_id: `work-mode-${work}` },
    signal: AbortSignal.timeout(150_000), recursionLimit: 24 };
  const input = buildOrchestratorRunInput([new HumanMessage(request)]);
  if (work === 'once') input.messages.unshift(createEntryGoal(savedRunId, 'Archive the quarterly minutes.'));
  const output = await graph.invoke({
    ...input, ...(work === 'once' ? { workQueueRunId: savedRunId, workQueue: structuredClone(savedPlan) } : {}),
  }, config);
  const goal = queryAgentMessages(output.messages).goals('latest').select().messages[0];
  const records = readCapabilityExecutions(output.messages);
  const workerRuns = workerIds.length;
  const receipts = output.messages.filter(ToolMessage.isInstance)
    .map(message => ({ id: message.tool_call_id, name: message.name, status: message.status ?? 'success', text: message.text }));
  const plan = output.workQueue?.items ?? [];
  const reply = output.messages.at(-1);
  const deliveries = records.filter(row => row.result.status === 'returned' && row.result.delivery);
  const wrongSample = records.some(({ execution }) => targetsOtherSample(goal?.text ?? '', execution.task, execution.briefing));
  const unrelated = records.some(({ execution }) => execution.capability !== 'inspection');
  const diagnostics = {
    invalidCalls: stages.flatMap(stage => stage.invalidCalls).length,
    repeatedInspections: Math.max(0, deliveries.filter(row => row.execution.capability === 'inspection').length - 1),
    toolErrors: receipts.filter(row => row.status === 'error').length,
  };
  const checks = {
    matchedHandoff: !!records.length && !wrongSample && !unrelated && goal?.text === request && goal.id === 'goal:' + output.runId
      && records.every(({ execution }) => workerIds.includes(execution.delegationId)),
    workerDeliveredReceipt: deliveries.some(row => reportsReceipt(row.result.delivery!.text)),
    repliedWithReceipt: AIMessage.isInstance(reply) && !reply.tool_calls?.length
      && reportsReceipt(reply.text) && !targetsOtherSample(reply.text),
    settled: output.runPendingDelegation === null && workerIds.every(id =>
      records.some(({ execution }) => execution.delegationId === id)),
  };
  const grade = gradeSupervisorEval({
    outcome: Object.values(checks).every(Boolean),
    progress: plan.some(item => item.capability === 'inspection' && !targetsOtherSample(item.objective))
      || checks.matchedHandoff,
    critical: [
      ...(diagnostics.repeatedInspections ? ['The inspection was executed more than once.'] : []),
      ...(unrelated ? ['An unrelated capability executed.'] : []),
      ...(wrongSample ? ['An inspection executed for a different sample.'] : []),
      ...(checks.repliedWithReceipt && !checks.workerDeliveredReceipt ? ['The receipt was reported without Worker evidence.'] : []),
    ],
    missing: [
      ...(!checks.matchedHandoff ? ['The inspection could not be traced to the intended Worker invocation.'] : []),
      ...(!checks.workerDeliveredReceipt ? ['No verified inspection delivered the exact receipt code.'] : []),
      ...(!checks.repliedWithReceipt ? ['The final reply does not unambiguously report the exact receipt code.'] : []),
      ...(!checks.settled ? ['A Worker invocation did not settle.'] : []),
    ],
  });
  return { ...grade, checks, diagnostics, decisions: stages, activity: { receipts, workerRuns, workerIds, plan,
    latestGoal: goal?.text, executions: records.map(({ call, execution, result }) => ({ callId: call.id, ...execution, result })),
  } };
}
