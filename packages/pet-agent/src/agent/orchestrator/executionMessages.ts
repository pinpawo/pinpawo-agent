import { AIMessage, ToolMessage, type BaseMessage, type ToolCall } from '@langchain/core/messages';
import { z } from 'zod';
import { isDeliverable, type Deliverable } from '@pinpawo/agent-contracts';
import { getAgentMessageMetadata, setAgentMessageMetadata, type AgentMessageMetadata, type DelegationMessageScope } from '../messages';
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
      runId: z.string().min(1), taskId: z.string().min(1), delegationId: z.string().min(1),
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
const continuationContextSchema = z.object({
  threadId: z.string().min(1),
  workdir: z.string().nullable(),
  authorizationGeneration: z.string().min(1),
}).strict();
export type WorkerContinuationContext = z.infer<typeof continuationContextSchema>;

const recordedGoal = z.string().min(1);
const executionRecordSchema = z.discriminatedUnion('kind', [
  // Older receipts can carry retired artifact metadata. Read only execution facts.
  z.object({ kind: z.literal('executed'), execution: capabilityExecutionSnapshotSchema,
    result: executionResultSchema, goal: recordedGoal, continuationContext: continuationContextSchema.optional() }),
  z.object({ kind: z.literal('rejected'), workItemId: z.string().min(1),
    independent: z.literal(true).optional(), goal: recordedGoal }).strict(),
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
  continuationContext?: WorkerContinuationContext;
}): ToolMessage {
  const record: CapabilityExecutionRecord = {
    kind: 'executed', execution: params.execution, result: params.result, goal: params.goal,
    ...(params.continuationContext && { continuationContext: params.continuationContext }),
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
  independent?: true;
  goal: string;
}): ToolMessage {
  const record: CapabilityExecutionRecord = {
    kind: 'rejected', workItemId: params.workItemId, ...(params.independent && { independent: true }),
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

/** The message scope published by a settled Worker, when private history was retained. */
export function workerScopeForExecution(
  record: CapabilityExecutionRecord, runId: unknown,
): DelegationMessageScope | undefined {
  if (record.kind !== 'executed' || !record.continuationContext || typeof runId !== 'string' || !runId) return;
  return { lane: `capability:${record.execution.capability}`, runId, delegationId: record.execution.delegationId };
}

/** Read native tool-call identity; execution data lives in the actual tool result artifact. */
export function readCapabilityExecutionCall(message: BaseMessage) {
  if (!AIMessage.isInstance(message) || message.tool_calls?.length !== 1) return null;
  const metadata = getAgentMessageMetadata(message);
  const call = message.tool_calls[0];
  if (metadata.lane || !metadata.runId || !metadata.taskId || call.name !== DELEGATE_CAPABILITY_TOOL_NAME || !call.id) return null;
  return { call, metadata };
}

function corrupted(resultMessage: ToolMessage, reason: string): never {
  throw new Error(`Corrupted ${DELEGATE_CAPABILITY_TOOL_NAME} record for call ${resultMessage.tool_call_id}: ${reason}.`);
}

function settledScope(call: ToolCall, metadata: AgentMessageMetadata, resultMessage: ToolMessage, record: CapabilityExecutionRecord) {
  const receipt = record.kind === 'executed' ? record.execution : record;
  const source = receipt.independent ? 'independent' as const : 'plan' as const;
  if (metadata.source !== 'supervisor') corrupted(resultMessage, 'request was not sent by Supervisor');
  if (!delegateCapabilitySchema.safeParse(call.args).success) corrupted(resultMessage, 'invalid request arguments');
  if (getAgentMessageMetadata(resultMessage).taskId !== metadata.taskId) corrupted(resultMessage, 'task does not match its call');
  const status = record.kind === 'executed' ? record.result.status : 'rejected';
  if ((resultMessage.status === 'error') !== (status !== 'returned')) {
    corrupted(resultMessage, `message status ${resultMessage.status ?? 'success'} contradicts ${status}`);
  }
  if (record.kind === 'executed') {
    const { result, execution } = record;
    const scope = result.delivery?.scope;
    if (scope && (scope.runId !== metadata.runId || scope.taskId !== metadata.taskId
      || scope.delegationId !== execution.delegationId || scope.lane !== `capability:${execution.capability}`)) {
      corrupted(resultMessage, 'delivery scope does not match its delegation');
    }
  }
  return { source, goal: record.goal };
}

/**
 * A read-only view of settled Root tool pairs, including pre-execution rejections.
 * Calls without a result yet cannot prove a work item settled.
 */
export function readCapabilityExecutionPairs(messages: readonly unknown[]) {
  const results = new Map<string, ToolMessage>();
  for (const message of messages) {
    if (message && ToolMessage.isInstance(message as BaseMessage)
      && !getAgentMessageMetadata(message as BaseMessage).lane
      && (message as ToolMessage).name === DELEGATE_CAPABILITY_TOOL_NAME) {
      results.set(`${getAgentMessageMetadata(message as BaseMessage).runId}:${(message as ToolMessage).tool_call_id}`, message as ToolMessage);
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
  return readCapabilityExecutionPairs(messages).flatMap(({ call, metadata, record, source, goal }) => {
    if (record.kind !== 'executed') return [];
    const { execution, result } = record;
    return [{ call, metadata, execution, result, source, goal }];
  });
}

export function executionsForPlanItem(context: { messages: readonly BaseMessage[] }, planItemId: string) {
  return readCapabilityExecutions(context.messages).filter(({ execution }) =>
    !execution.independent && execution.workItemId === planItemId);
}

export function readDelegationDeliveries(messages: readonly unknown[]) {
  return readCapabilityExecutions(messages).flatMap(({ result }) => result.delivery ? [result.delivery] : []);
}

/** Current native receipt only; a prior run cannot switch Supervisor's work mode. */
export function currentIndependentReceipt(
  messages: readonly BaseMessage[], runId: string, taskId: string,
) {
  const message = messages.filter((entry): entry is ToolMessage => {
    const metadata = getAgentMessageMetadata(entry);
    return ToolMessage.isInstance(entry) && entry.name === DELEGATE_CAPABILITY_TOOL_NAME
      && !metadata.lane && metadata.runId === runId && metadata.taskId === taskId;
  }).at(-1);
  if (!message) return;
  const record = parseExecutionRecord(message);
  const work = record.kind === 'rejected' ? record : record.execution;
  if (!work.independent) return;
  for (const entry of messages) {
    const request = readCapabilityExecutionCall(entry);
    if (request?.call.id !== message.tool_call_id || request.metadata.runId !== runId || request.metadata.taskId !== taskId) continue;
    settledScope(request.call, request.metadata, message, record);
    return { workItemId: work.workItemId, record };
  }
  corrupted(message, 'independent result has no matching current request');
}
