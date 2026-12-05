import { adjustPlanSchema, delegateCapabilitySchema, isSupervisorControlTool, type PendingDelegation } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import { createCapabilityExecutionMessage, readCapabilityExecutionCall } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts';
import { readDelegationHandoff } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/delegationHandoff';
import { supervisorReply } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage, type ToolCall } from '@langchain/core/messages';
import type { RunSupervisorInput, RunSupervisorResult } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import { parseSupervisorControl } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { createCapabilityDisclosureState } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityDisclosure';
import { setAgentMessageMetadata } from '../../../packages/pet-agent/src/agent/messages';

export function hasSuccessfulReceipt(call: ToolCall, messages: readonly BaseMessage[]) {
  return Boolean(call.id && messages.some(message => ToolMessage.isInstance(message)
    && message.name === call.name && message.tool_call_id === call.id && message.status !== 'error'));
}

/** A decision probe stops with a pending native call. The Root handoff identifies its work. */
export function readSupervisorHandoff(result: Pick<RunSupervisorResult, 'messages'> & { runPendingDelegation?: PendingDelegation | null }) {
  const last = result.messages.at(-1);
  const dispatch = last && readCapabilityExecutionCall(last);
  if (!dispatch) return null;
  const { call, metadata } = dispatch;
  const work = readDelegationHandoff({ messages: result.messages, runId: metadata.runId, taskId: metadata.taskId,
    runPendingDelegation: result.runPendingDelegation }, call.id);
  return work && { work, call };
}

/** Project the last successful state change or the native delegation that reached Root. */
export function readSupervisorDecision(result: Parameters<typeof readSupervisorHandoff>[0]) {
  const call = result.messages.flatMap(message => AIMessage.isInstance(message) ? message.tool_calls ?? [] : [])
    .filter(call => isSupervisorControlTool(call.name) && call.name !== 'delegate_capability'
      && hasSuccessfulReceipt(call, result.messages)).at(-1);
  if (!call) {
    if (supervisorReply(result) !== undefined) return { reply: supervisorReply(result), name: undefined };
    // A resumed pending task can be executed without another plan/review decision.
    const dispatch = readSupervisorHandoff(result);
    if (dispatch) {
      return { name: 'delegate_capability' as const, args: delegateCapabilitySchema.parse(dispatch.call.args) };
    }
    throw new Error('Evaluation result has no internal control decision.');
  }
  // Saved evaluations may carry a successful plan revision under the former submit_work contract.
  if (call.name === 'submit_work' && call.args.source === 'plan' && call.args.revision !== undefined) {
    return { name: 'adjust_plan' as const, args: adjustPlanSchema.parse({ ...call.args.revision, tasks: call.args.tasks }) };
  }
  const control = parseSupervisorControl({ name: call.name, args: call.args });
  // Evaluation projection only: the reply comes from the final AIMessage, never review args.
  return control.name === 'review_current' ? { ...control, args: { ...control.args, reply: supervisorReply(result) } } : control;
}
export type SupervisorDecision = ReturnType<typeof readSupervisorDecision>;

/** Evaluation-only factual checkpoint, without invoking any executor. */
export function supervisorFixture(params: {
  catalog: RunSupervisorInput['catalog'];
  runId: string;
  goal: string;
  task?: string;
  capability?: string;
  evidence?: string;
  itemId?: string;
  remaining?: Array<{ capability: string; objective: string }>;
}): RunSupervisorInput {
  const itemId = params.itemId ?? 'current';
  const capability = params.capability ?? 'general';
  const messages = [new HumanMessage(params.goal)];
  const input: RunSupervisorInput = {
    work: 'plan',
    mode: params.task ? 'boundary' : 'entry',
    inputId: `${params.task ? 'boundary' : 'entry'}:${params.runId}`,
    runId: params.runId, taskId: params.runId, userRequest: params.goal, messages,
    catalog: params.catalog, capabilityDisclosure: createCapabilityDisclosureState({ catalog: params.catalog }),
    state: { runId: params.task ? params.runId : null, goal: params.goal, plan: [
      ...(params.task ? [{ id: itemId, objective: params.task, capability, status: 'pending' as const }] : []),
      ...(params.remaining ?? []).map((task, i) => ({ ...task, id: `next:${i}`, status: 'pending' as const })),
    ] },
  };
  if (!params.task || !params.evidence) return input;
  const id = `execute-fixture:${params.runId}`;
  const metadata = { runId: params.runId, taskId: params.runId };
  const briefing = 'Execute the confirmed task.';
  return { ...input, messages: [...messages,
    setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
      id, name: 'delegate_capability', type: 'tool_call',
      args: { briefing },
    }] }), { ...metadata, source: 'supervisor' }),
    createCapabilityExecutionMessage({ callId: id, metadata, goal: params.goal,
      execution: { workItemId: itemId, delegationId: 'delegation-fixture', capability, task: params.task, briefing },
      result: { status: 'returned', delivery: { id: `delivery:${id}`, task: params.task, text: params.evidence,
        scope: { ...metadata, lane: `capability:${capability}`, delegationId: 'delegation-fixture' } } } }),
  ] };
}
