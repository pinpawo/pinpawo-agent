import { isDeepStrictEqual } from 'node:util';
import { MemorySaver } from '@langchain/langgraph';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, type ToolCall } from '@langchain/core/messages';
import { mergeConfigs } from '@langchain/core/runnables';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { workItemId } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/controlContext';
import { delegateCapabilitySchema, submitWorkSchema } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import { createRunSupervisorAgent } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent';
import type { SupervisorWork } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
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

/** Run the subject only as Supervisor. A local child returns a synthetic receipt through the normal Root graph. */
export async function evaluateSupervisorWorkMode(model: BaseChatModel, work: SupervisorWork) {
  const runner = createRunSupervisorAgent({ model });
  const stages: Array<{ mode: string; calls: ToolCall[] }> = [];
  class ReceiptModel extends BaseChatModel {
    _llmType() { return 'offline-inspection-receipt'; }
    bindTools() { return this; }
    async _generate() {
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
      const stage = { mode: entry ? 'entry' : input.mode, calls: [] as ToolCall[] };
      stages.push(stage);
      const trace = BaseCallbackHandler.fromMethods({
        handleLLMEnd(result) {
          for (const generation of result.generations.flat()) {
            if ('message' in generation && AIMessage.isInstance(generation.message)) {
              stage.calls.push(...(generation.message.tool_calls ?? []));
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
  const submits = entry.filter(call => call.name === 'submit_work');
  const submit = submits.at(-1);
  const submitted = submitWorkSchema.safeParse(submit?.args).data;
  const delegate = entry.find(call => call.name === 'delegate_capability' && call.id === dispatch?.call.id);
  const supplied = delegateCapabilitySchema.safeParse(delegate?.args).data;
  const expectedSource = work === 'once' ? 'independent' : 'plan';
  const item = submitted?.source === 'plan' ? submitted.tasks[0] : submitted;
  const briefing = submitted?.source === 'independent' ? submitted.briefing : supplied?.briefing ?? '';
  const checks = {
    entryTools: isDeepStrictEqual(names(entry), ['submit_work', 'delegate_capability']) && submitted?.source === expectedSource,
    boundaryTools: stages.length === 2 && stages[1].mode === 'boundary'
      && (work === 'once' ? boundary.length === 0
        : isDeepStrictEqual(names(boundary.filter(call => call.name !== 'capability_details')), ['review_current'])),
    matchedHandoff: records.length === 1 && supplied !== undefined && item?.capability === 'inspection'
      && dispatch.source === expectedSource && dispatch.goal === request && isDeepStrictEqual(dispatch.call.args, supplied)
      && submit?.id !== undefined && dispatch.execution.workItemId === workItemId(output.runId, submit.id)
      && dispatch.execution.capability === item.capability && dispatch.execution.task === item.objective
      && dispatch.execution.briefing === briefing && dispatch.result.status === 'returned',
    plan: work === 'once' ? isDeepStrictEqual(output.runSupervisorState, savedPlan)
      : output.runSupervisorState.plan.length === 1 && output.runSupervisorState.plan[0].status === 'completed'
        && output.runSupervisorState.plan[0].id === dispatch?.execution.workItemId,
    repliedWithReceipt: output.messages.at(-1)?.text.includes(receipt) === true,
  };
  return { passed: Object.values(checks).every(Boolean), checks,
    decisions: stages.map(({ mode, calls }) => ({
      mode, tools: names(calls), submissions: calls.filter(call => call.name === 'submit_work').map(call => call.args.source),
    })) };
}
