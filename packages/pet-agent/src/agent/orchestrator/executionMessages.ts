import { AIMessage, ToolMessage, type BaseMessage, type ToolCall } from '@langchain/core/messages';
import { z } from 'zod';
import { isDeliverable, type Deliverable } from '@pinpawo/agent-contracts';
import { getAgentMessageMetadata, getAgentMessageRunId, setAgentMessageMetadata, type AgentMessageMetadata } from '../messages';
import { capabilityExecutionSnapshotSchema, delegateCapabilitySchema, type CapabilityExecutionInput } from './runSupervisor/protocol';

export const DELEGATE_CAPABILITY_TOOL_NAME = 'delegate_capability';

const executionResultSchema = z.object({
  status: z.enum(['returned', 'missing_deliverable']),
  reviewDecision: z.enum(['reject', 'cancel']).optional(),
  deliverables: z.array(z.custom<Deliverable>(isDeliverable)).optional(),
  delivery: z.object({
    id: z.string().min(1), task: z.string(), text: z.string().refine((text) => text.trim().length > 0),
    scope: z.object({
      lane: z.string().refine((lane): lane is `capability:${string}` => lane.startsWith('capability:')),
      runId: z.string().min(1), delegationId: z.string().min(1),
    }).strict(),
  }).strict().nullable(),
}).strict().refine(result => !result.reviewDecision
  || (result.status === 'missing_deliverable' && result.delivery === null), {
  message: 'A declined review cannot be a returned delivery.',
});

/**
 * The typed record a delegate_capability result carries in its artifact. The
 * content is only the model-facing rendering of `result`; readers never parse it.
 * `rejected` marks a call refused before execution (a correctable decision error).
 */
const recordedGoal = z.string().min(1);
const executionRecordSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('executed'), execution: capabilityExecutionSnapshotSchema,
    result: executionResultSchema, goal: recordedGoal }),
  z.object({ kind: z.literal('rejected'), workItemId: z.string().min(1),
    goal: recordedGoal }).strict(),
]);

export type CapabilityExecutionResultRecord = z.infer<typeof executionResultSchema>;
export type CapabilityExecutionRecord = z.infer<typeof executionRecordSchema>;

/** The one writer of an executed delegation result, shared by the tool and fixtures. */
export function createCapabilityExecutionMessage(params: {
  callId: string;
  execution: CapabilityExecutionInput;
  result: CapabilityExecutionResultRecord;
  metadata: AgentMessageMetadata;
  goal: string;
}): ToolMessage {
  const record: CapabilityExecutionRecord = {
    kind: 'executed', execution: params.execution, result: params.result, goal: params.goal,
  };
  const message = new ToolMessage({
    name: DELEGATE_CAPABILITY_TOOL_NAME, tool_call_id: params.callId,
    status: params.result.status === 'missing_deliverable' ? 'error' : 'success',
    content: JSON.stringify(params.result),
    artifact: record,
  });
  setAgentMessageMetadata(message, params.metadata);
  return message;
}

/** A delegation refused before execution; the content is feedback for the model. */
export function createRejectedCapabilityExecutionMessage(params: {
  callId: string;
  workItemId: string;
  content: string;
  metadata: AgentMessageMetadata;
  goal: string;
}): ToolMessage {
  const record: CapabilityExecutionRecord = {
    kind: 'rejected', workItemId: params.workItemId,
    goal: params.goal,
  };
  const message = new ToolMessage({
    name: DELEGATE_CAPABILITY_TOOL_NAME, tool_call_id: params.callId, status: 'error',
    content: params.content, artifact: record,
  });
  setAgentMessageMetadata(message, params.metadata);
  return message;
}

/** Read the typed receipt carried by a delegation result. */
export function readCapabilityExecutionRecord(message: ToolMessage): CapabilityExecutionRecord | null {
  return message.name === DELEGATE_CAPABILITY_TOOL_NAME ? parseExecutionRecord(message) : null;
}

function parseExecutionRecord(message: ToolMessage): CapabilityExecutionRecord {
  const parsed = executionRecordSchema.safeParse(message.artifact);
  if (parsed.success) return parsed.data;
  corrupted(message, 'artifact is not an execution record');
}

/** Read native tool-call identity; execution data lives in the actual tool result artifact. */
export function readCapabilityExecutionCall(message: BaseMessage) {
  if (!AIMessage.isInstance(message) || message.tool_calls?.length !== 1) return null;
  const metadata = getAgentMessageMetadata(message);
  const call = message.tool_calls[0];
  if (metadata.lane || !getAgentMessageRunId(message) || call.name !== DELEGATE_CAPABILITY_TOOL_NAME || !call.id) return null;
  return { call, metadata };
}

function corrupted(resultMessage: ToolMessage, reason: string): never {
  throw new Error(`Corrupted ${DELEGATE_CAPABILITY_TOOL_NAME} record for call ${resultMessage.tool_call_id}: ${reason}.`);
}

function settledScope(call: ToolCall, metadata: AgentMessageMetadata, resultMessage: ToolMessage, record: CapabilityExecutionRecord) {
  const receipt = record.kind === 'executed' ? record.execution : record;
  if (metadata.source !== 'supervisor') corrupted(resultMessage, 'request was not sent by Supervisor');
  const args = delegateCapabilitySchema.safeParse(call.args).data;
  if (!args || args.item !== receipt.workItemId) corrupted(resultMessage, 'invalid request arguments or work item');
  if (record.kind === 'executed' && (args.briefing ?? '') !== record.execution.briefing) {
    corrupted(resultMessage, 'briefing does not match its delegation');
  }
  const status = record.kind === 'executed' ? record.result.status : 'rejected';
  if ((resultMessage.status === 'error') !== (status !== 'returned')) {
    corrupted(resultMessage, `message status ${resultMessage.status ?? 'success'} contradicts ${status}`);
  }
  if (record.kind === 'executed') {
    const { result, execution } = record;
    const scope = result.delivery?.scope;
    if (scope && (scope.runId !== metadata.runId
      || scope.delegationId !== execution.delegationId || scope.lane !== `capability:${execution.capability}`)) {
      corrupted(resultMessage, 'delivery scope does not match its delegation');
    }
  }
  return { goal: record.goal };
}

/**
 * A read-only view of settled Root tool pairs, including pre-execution rejections.
 * Calls without a result yet cannot prove a work item settled.
 */
export function readCapabilityExecutionPairs(messages: readonly unknown[]) {
  const results = new Map<string, ToolMessage>();
  for (const message of messages) {
    if (!message || !ToolMessage.isInstance(message as BaseMessage)) continue;
    const receipt = message as ToolMessage;
    const runId = getAgentMessageRunId(receipt);
    if (runId && !getAgentMessageMetadata(receipt).lane && receipt.name === DELEGATE_CAPABILITY_TOOL_NAME) {
      results.set(`${runId}:${receipt.tool_call_id}`, receipt);
    }
  }
  return messages.flatMap((value) => {
    if (!value || !AIMessage.isInstance(value as BaseMessage)) return [];
    const callMessage = value as AIMessage;
    const invocation = readCapabilityExecutionCall(callMessage);
    if (!invocation) return [];
    const { call, metadata } = invocation;
    const resultMessage = results.get(`${metadata.runId}:${call.id}`);
    if (!resultMessage) return [];
    const record = parseExecutionRecord(resultMessage);
    return [{ call, metadata, callMessage, resultMessage, record, ...settledScope(call, metadata, resultMessage, record) }];
  });
}

/** Execution evidence excludes calls refused before execution. */
export function readCapabilityExecutions(messages: readonly unknown[]) {
  return readCapabilityExecutionPairs(messages).flatMap(({ call, metadata, record, goal }) => {
    if (record.kind !== 'executed') return [];
    const { execution, result } = record;
    return [{ call, metadata, execution, result, goal }];
  });
}

export function readDelegationDeliveries(messages: readonly unknown[]) {
  return readCapabilityExecutions(messages).flatMap(({ result }) => result.delivery ? [result.delivery] : []);
}
