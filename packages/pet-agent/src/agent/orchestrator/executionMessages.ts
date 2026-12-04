import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { isDeliverable, type Deliverable } from '@pinpawo/agent-contracts';
import { getAgentMessageMetadata, setAgentMessageMetadata, type AgentMessageMetadata } from '../messages';
import { capabilityExecutionSnapshotSchema, type CapabilityExecutionInput } from './runSupervisor/protocol';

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

const legacyPlanExecutionSchema = capabilityExecutionSnapshotSchema.omit({ workItemId: true, independent: true })
  .extend({ planItemId: z.string().min(1) });
type LegacyPlanExecution = z.infer<typeof legacyPlanExecutionSchema>;

function normalizePlanExecution({ planItemId, ...execution }: LegacyPlanExecution): CapabilityExecutionInput {
  return { ...execution, workItemId: planItemId };
}

const legacyRejectionSchema = z.object({ kind: z.literal('rejected') }).strict();

/**
 * The typed record a delegate_capability result carries in its artifact. The
 * content is only the model-facing rendering of `result`; readers never parse it.
 * `rejected` marks a call refused before execution (a correctable decision error).
 */
const executionRecordSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('executed'), result: executionResultSchema,
    execution: z.union([capabilityExecutionSnapshotSchema, legacyPlanExecutionSchema.transform(normalizePlanExecution)]),
  }).strict(),
  z.object({ kind: z.literal('rejected'), workItemId: z.string().min(1), independent: z.literal(true).optional() }).strict(),
]);

export type CapabilityExecutionResultRecord = z.infer<typeof executionResultSchema>;
export type CapabilityExecutionRecord = z.infer<typeof executionRecordSchema>;

/** The one writer of an executed delegation result, shared by the tool and fixtures. */
export function createCapabilityExecutionMessage(params: {
  callId: string;
  execution: CapabilityExecutionInput;
  result: CapabilityExecutionResultRecord;
  metadata: AgentMessageMetadata;
}): ToolMessage {
  const record: CapabilityExecutionRecord = { kind: 'executed', execution: params.execution, result: params.result };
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
}): ToolMessage {
  const record: CapabilityExecutionRecord = {
    kind: 'rejected', workItemId: params.workItemId, ...(params.independent && { independent: true }),
  };
  const message = new ToolMessage({
    name: DELEGATE_CAPABILITY_TOOL_NAME, tool_call_id: params.callId, status: 'error',
    content: params.content, artifact: record,
  });
  setAgentMessageMetadata(message, params.metadata);
  return message;
}

/** Read typed work evidence. Legacy rejections did not have a work identity. */
export function readCapabilityExecutionRecord(message: ToolMessage): CapabilityExecutionRecord | null {
  if (message.name !== DELEGATE_CAPABILITY_TOOL_NAME) return null;
  const parsed = executionRecordSchema.safeParse(message.artifact);
  if (parsed.success) return parsed.data;
  if (legacyRejectionSchema.safeParse(message.artifact).success) return null;
  corrupted(message, 'artifact is not an execution record');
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
    const record = readCapabilityExecutionRecord(resultMessage);
    if (!record) return [];
    const { workItemId, independent } = record.kind === 'executed' ? record.execution : record;
    if (('item' in call.args || 'origin' in call.args) && (call.args.item?.id !== workItemId
      || call.args.origin?.source !== (independent ? 'independent' : 'plan'))) {
      corrupted(resultMessage, 'work item or origin does not match its call');
    }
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
    return [{ call, metadata, callMessage, resultMessage, record }];
  });
}

/** Execution evidence excludes calls refused before execution. */
export function readCapabilityExecutions(messages: readonly unknown[]) {
  return readCapabilityExecutionPairs(messages).flatMap(({ call, metadata, record }) => record.kind === 'executed'
    ? [{ call, metadata, execution: record.execution, result: record.result }] : []);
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
  const record = readCapabilityExecutionRecord(message);
  if (!record) return;
  const { independent, workItemId } = record.kind === 'rejected' ? record : record.execution;
  if (!independent) return;
  const request = messages.some(entry => {
    const invocation = readCapabilityExecutionCall(entry);
    return invocation?.call.id === message.tool_call_id && invocation.metadata.runId === runId
      && invocation.metadata.taskId === taskId && invocation.call.args.origin?.source === 'independent'
      && invocation.call.args.item?.id === workItemId;
  });
  if (!request) corrupted(message, 'independent result has no matching current request');
  return { workItemId, record };
}
