import { delegateCapabilitySchema, isSupervisorControlTool, type PendingDelegation } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import { createCapabilityExecutionMessage, readCapabilityExecutionCall } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts';
import { readDelegationHandoff } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/delegationHandoff';
import { parseSupervisorControl, supervisorReply } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage, type ToolCall } from '@langchain/core/messages';
import type { RunSupervisorInput, RunSupervisorResult } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import { createCapabilityDisclosureState } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityDisclosure';
import { createEntryGoal, queryAgentMessages, setAgentMessageMetadata } from '../../../packages/pet-agent/src/agent/messages';

export function fixtureGoal(input: Pick<RunSupervisorInput, 'messages'>) {
  const goal = queryAgentMessages(input.messages).goals('latest').select().messages[0];
  if (!goal) throw new Error('Supervisor fixture requires an Entry goal.');
  return goal.text;
}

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
  const work = readDelegationHandoff({ messages: result.messages, runId: metadata.runId,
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
    // A resumed pending task can be executed without another checklist change.
    const dispatch = readSupervisorHandoff(result);
    if (dispatch) {
      return { name: 'delegate_capability' as const, args: delegateCapabilitySchema.parse(dispatch.call.args) };
    }
    throw new Error('Evaluation result has no internal control decision.');
  }
  return parseSupervisorControl(call);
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
  idPrefix?: string;
  completed?: Array<{ capability: string; objective: string }>;
  remaining?: Array<{ capability: string; objective: string }>;
}): RunSupervisorInput {
  const idPrefix = params.idPrefix ?? 'fixture';
  const completed = params.completed ?? [];
  const itemId = `${idPrefix}-${completed.length + 1}`;
  const priorCount = completed.length + (params.task ? 1 : 0);
  const capability = params.capability ?? 'general';
  const messages = [
    setAgentMessageMetadata(new HumanMessage(params.goal), { runId: params.runId }),
    createEntryGoal(params.runId, params.goal),
  ];
  const input: RunSupervisorInput = {
    mode: params.task ? 'boundary' : 'entry',
    inputId: `${params.task ? 'boundary' : 'entry'}:${params.runId}`,
    runId: params.runId, messages,
    catalog: params.catalog, capabilityDisclosure: createCapabilityDisclosureState({ catalog: params.catalog }),
    state: { runId: params.task ? params.runId : null, idPrefix, plan: [
      ...completed.map((task, i) => ({ ...task, id: `${idPrefix}-${i + 1}`, status: 'completed' as const })),
      ...(params.task ? [{ id: itemId, objective: params.task, capability, status: 'pending' as const }] : []),
      ...(params.remaining ?? []).map((task, i) => ({ ...task, id: `${idPrefix}-${priorCount + 1 + i}`, status: 'pending' as const })),
    ] },
  };
  if (!params.task || !params.evidence) return input;
  const id = `execute-fixture:${params.runId}`;
  const metadata = { runId: params.runId };
  const briefing = 'Execute the confirmed task.';
  return { ...input, messages: [...messages,
    setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
      id, name: 'delegate_capability', type: 'tool_call',
      args: { item: itemId, briefing },
    }] }), { ...metadata, source: 'supervisor' }),
    createCapabilityExecutionMessage({ callId: id, metadata,
      execution: { workItemId: itemId, delegationId: 'delegation-fixture', capability, task: params.task, briefing },
      result: { status: 'returned', delivery: { id: `delivery:${id}`, task: params.task, text: params.evidence,
        scope: { ...metadata, lane: `capability:${capability}`, delegationId: 'delegation-fixture' } } } }),
  ] };
}
