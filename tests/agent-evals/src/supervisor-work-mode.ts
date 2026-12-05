import { isDeepStrictEqual } from 'node:util';
import { MemorySaver } from '@langchain/langgraph';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type InvalidToolCall, type ToolCall } from '@langchain/core/messages';
import { mergeConfigs } from '@langchain/core/runnables';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { workItemId } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/controlContext';
import { delegateCapabilitySchema, submitWorkSchema } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import { createRunSupervisorAgent } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent';
import type { SupervisorWork } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import type { RunSupervisorState } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { readCapabilityExecutionCall, readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';

const request = 'Look up the inspection receipt for sample MERCURY and report its exact receipt code.';
const receipt = 'VCH-8042-Z';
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

/** Run the subject only as Supervisor. A local child returns a synthetic receipt through the normal Root graph. */
export async function evaluateSupervisorWorkMode(model: BaseChatModel, work: SupervisorWork) {
  const runner = createRunSupervisorAgent({ model });
  const stages: Array<{ mode: string; calls: ToolCall[]; invalidCalls: InvalidToolCall[] }> = [];
  let workerRuns = 0;
  class ReceiptModel extends BaseChatModel {
    _llmType() { return 'offline-inspection-receipt'; }
    bindTools() { return this; }
    async _generate() {
      workerRuns++;
      const message = new AIMessage(`Sample MERCURY has receipt ${receipt}.`);
      return { generations: [{ message, text: message.text }] };
    }
  }
  const receiptModel = new ReceiptModel({});
  const graph = createOrchestratorGraph({
    models: { act: model, answer: receiptModel, subagent: receiptModel },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: { invoke(input, config) {
      // Start at the real Supervisor boundary while Entry's Once route is still deferred.
      const entry = stages.length === 0;
      const stage: (typeof stages)[number] = { mode: entry ? 'entry' : input.mode, calls: [], invalidCalls: [] };
      stages.push(stage);
      const trace = BaseCallbackHandler.fromMethods({
        handleLLMEnd(result) {
          for (const generation of result.generations.flat()) {
            if ('message' in generation && AIMessage.isInstance(generation.message)) {
              stage.calls.push(...(generation.message.tool_calls ?? []));
              if (work === 'once') stage.invalidCalls.push(...(generation.message.invalid_tool_calls ?? []));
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
  const [dispatch] = records;
  const entry = stages[0]!.calls.filter(call => call.name !== 'capability_details');
  const boundary = stages[1]?.calls ?? [];
  const names = (calls: ToolCall[]) => calls.map(({ name }) => name);
  // The provider can omit or reuse call IDs. The saved receipt identifies the submission Root actually used.
  const confirmation = work === 'once' && dispatch ? output.messages.findIndex(message =>
    ToolMessage.isInstance(message) && message.name === 'submit_work' && message.status !== 'error'
    && workItemId(output.runId, message.tool_call_id) === dispatch.execution.workItemId) : -1;
  const confirmationMessage = output.messages[confirmation];
  const confirmedId = ToolMessage.isInstance(confirmationMessage) ? confirmationMessage.tool_call_id : undefined;
  const submit = work === 'once' ? output.messages.slice(0, Math.max(0, confirmation))
    .flatMap(message => AIMessage.isInstance(message) ? message.tool_calls ?? [] : [])
    .find(call => call.name === 'submit_work' && call.id === confirmedId)
    : entry.filter(call => call.name === 'submit_work').at(-1);
  const submitted = submitWorkSchema.safeParse(submit?.args).data;
  const delegate = work === 'once' ? dispatch?.call
    : entry.find(call => call.name === 'delegate_capability' && call.id === dispatch?.call.id);
  const supplied = delegateCapabilitySchema.safeParse(delegate?.args).data;
  const expectedSource = work === 'once' ? 'independent' : 'plan';
  const item = submitted?.source === 'plan' ? submitted.tasks[0] : submitted;
  const briefing = submitted?.source === 'independent' ? submitted.briefing : supplied?.briefing ?? '';
  const onceBoundary = [...boundary, ...(stages[1]?.invalidCalls ?? [])];
  const onceEntry = [...entry, ...stages[0]!.invalidCalls];
  const attempts = stages.flatMap(stage => [...stage.calls, ...stage.invalidCalls]);
  const submissions = output.messages.flatMap(message => ToolMessage.isInstance(message) && message.name === 'submit_work'
    ? [{ id: message.tool_call_id, status: message.status ?? 'success',
      ...(message.status === 'error' ? { error: message.text } : {}) }] : []);
  const counted = {
    submit_work: attempts.filter(call => call.name === 'submit_work').length,
    delegate_capability: attempts.filter(call => call.name === 'delegate_capability').length,
    review_current: attempts.filter(call => call.name === 'review_current').length,
  };
  const dispatchIndex = dispatch ? output.messages.findIndex(message =>
    readCapabilityExecutionCall(message)?.call.id === dispatch.call.id) : -1;
  const reply = output.messages.at(-1);
  const checks = {
    entryTools: isDeepStrictEqual((work === 'once' ? onceEntry : entry).map(call => call.name), ['submit_work', 'delegate_capability'])
      && submitted?.source === expectedSource,
    boundaryTools: stages.length === 2 && stages[1].mode === 'boundary'
      && (work === 'once' ? onceBoundary.length <= 1 && onceBoundary.every(call => call.name === 'review_current')
        : isDeepStrictEqual(names(boundary.filter(call => call.name !== 'capability_details')), ['review_current'])),
    matchedHandoff: records.length === 1 && supplied !== undefined && item?.capability === 'inspection'
      && dispatch.source === expectedSource && dispatch.goal === request && isDeepStrictEqual(dispatch.call.args, supplied)
      && submit?.id !== undefined && dispatch.execution.workItemId === workItemId(output.runId, submit.id)
      && dispatch.execution.capability === item.capability && dispatch.execution.task === item.objective
      && dispatch.execution.briefing === briefing && dispatch.result.status === 'returned',
    plan: work === 'once' ? preservesOncePlan(output.runSupervisorState)
      : output.runSupervisorState.plan.length === 1 && output.runSupervisorState.plan[0].status === 'completed'
        && output.runSupervisorState.plan[0].id === dispatch?.execution.workItemId,
    repliedWithReceipt: reply?.text.includes(receipt) === true
      && (work === 'plan' || (AIMessage.isInstance(reply) && !reply.tool_calls?.length)),
    ...(work === 'once' && {
      noRepeatedActions: Object.values(counted).every(count => count <= 1),
      submittedBeforeDelegation: confirmation >= 0 && confirmation < dispatchIndex,
      executionOnce: records.length === 1 && workerRuns === 1,
      settled: output.runPendingDelegation === null && output.runIterationCount === 1,
    }),
  };
  return { passed: Object.values(checks).every(Boolean), checks,
    decisions: stages.map(({ mode, calls, invalidCalls }) => ({
      mode, tools: names(calls), submissions: calls.filter(call => call.name === 'submit_work').map(call => call.args.source),
      ...(invalidCalls.length > 0 && { invalidCalls }),
    })),
    ...(work === 'once' && { activity: { attempts: counted, submissions, workerRuns,
      executions: records.map(({ call, execution }) => ({ callId: call.id, workItemId: execution.workItemId })),
    } }),
  };
}
