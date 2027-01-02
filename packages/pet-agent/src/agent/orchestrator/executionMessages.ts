import { AIMessage, ToolMessage, type BaseMessage, type ToolCall } from '@langchain/core/messages';
import { z } from 'zod';
import { isDeliverable, type Deliverable } from '@pinpawo/agent-contracts';
import { SUBAGENT_GUARD_STOP_REASONS } from '../../subagent/guardStop';
import {
  DELEGATE_CAPABILITY_TOOL_NAME, getAgentMessageMetadata, getAgentMessageRunId,
  setAgentMessageMetadata, type AgentMessageMetadata,
} from '../messages';
import { capabilityExecutionSnapshotSchema, delegateCapabilitySchema, type CapabilityExecutionInput } from './runSupervisor/protocol';
import { identity } from './runSupervisor/controlContext';

export { DELEGATE_CAPABILITY_TOOL_NAME };

/** A persisted delegation uses a shape this reader cannot interpret. */
export class IncompatibleExecutionRecordError extends Error {}

const executionResultSchema = z.object({
  status: z.enum(['returned', 'stopped']),
  stopReason: z.enum(SUBAGENT_GUARD_STOP_REASONS).optional(),
  deliverables: z.array(z.custom<Deliverable>(isDeliverable)).optional(),
  delivery: z.object({
    task: z.string(), text: z.string().refine((text) => text.trim().length > 0),
    scope: z.object({
      lane: z.string().refine((lane): lane is `capability:${string}` => lane.startsWith('capability:')),
      runId: z.string().min(1), delegationId: z.string().min(1),
    }).strict(),
  }).strict().nullable(),
}).strict().refine(result => result.status === 'stopped' ? result.delivery === null : result.stopReason === undefined, {
  message: 'A stopped Worker cannot deliver final text and a returned Worker cannot have a guard stop.',
});

/**
 * The typed record a delegate_capability result carries in its artifact. The
 * content is only the model-facing rendering of `result`; readers never parse it.
 * `rejected` marks a call refused before execution (a correctable decision error).
 */
const executionRecordSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('executed'), execution: capabilityExecutionSnapshotSchema,
    result: executionResultSchema }),
  z.object({ kind: z.literal('rejected'), workItemId: z.string().min(1) }).strict(),
]);

export type CapabilityExecutionResultRecord = z.infer<typeof executionResultSchema>;
export type CapabilityExecutionRecord = z.infer<typeof executionRecordSchema>;

/** The one writer of an executed delegation result, shared by Root and fixtures. */
export function createCapabilityExecutionMessage(params: {
  callId: string;
  messageId?: string;
  execution: CapabilityExecutionInput;
  result: CapabilityExecutionResultRecord;
  metadata: AgentMessageMetadata;
}): ToolMessage {
  const record: CapabilityExecutionRecord = {
    kind: 'executed', execution: params.execution, result: params.result,
  };
  // Assign the final ID before rendering. Providers carry tool_call_id for
  // pairing but may omit the ToolMessage ID needed for a later lookup.
  const id = params.messageId ?? identity('delegation-receipt', params.execution.delegationId);
  const message = new ToolMessage({
    id, name: DELEGATE_CAPABILITY_TOOL_NAME, tool_call_id: params.callId,
    status: params.result.status === 'stopped' ? 'error' : 'success',
    content: JSON.stringify({ ...params.result, message_id: id }),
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
}): ToolMessage {
  const record: CapabilityExecutionRecord = {
    kind: 'rejected', workItemId: params.workItemId,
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
  corrupted(message, 'artifact is not an execution record', parsed.error.issues);
}

/** Read native tool-call identity; execution data lives in the actual tool result artifact. */
export function readCapabilityExecutionCall(message: BaseMessage) {
  if (!AIMessage.isInstance(message) || message.tool_calls?.length !== 1) return null;
  const metadata = getAgentMessageMetadata(message);
  const call = message.tool_calls[0];
  if (metadata.lane || !getAgentMessageRunId(message) || call.name !== DELEGATE_CAPABILITY_TOOL_NAME || !call.id) return null;
  return { call, metadata };
}

function corrupted(resultMessage: ToolMessage, reason: string, issues: z.ZodIssue[] = []): never {
  const message = `Corrupted ${DELEGATE_CAPABILITY_TOOL_NAME} record for call ${resultMessage.tool_call_id}: ${reason}.`;
  // Only structural differences warrant opening a new session. Preserve errors
  // for missing receipts, invalid values and contradictory execution evidence.
  if (issues.some(issue => issue.code === 'unrecognized_keys'
    || (issue.code === 'invalid_type' && issue.path.length > 0))) {
    throw new IncompatibleExecutionRecordError(message);
  }
  throw new Error(message);
}

function validateReceipt(call: ToolCall, metadata: AgentMessageMetadata, resultMessage: ToolMessage, record: CapabilityExecutionRecord) {
  const receipt = record.kind === 'executed' ? record.execution : record;
  if (metadata.source !== 'supervisor') corrupted(resultMessage, 'request was not sent by Supervisor');
  const parsed = delegateCapabilitySchema.safeParse(call.args);
  if (!parsed.success) corrupted(resultMessage, 'invalid request arguments or work item', parsed.error.issues);
  const args = parsed.data;
  if (args.item !== receipt.workItemId) corrupted(resultMessage, 'invalid request arguments or work item');
  if (record.kind === 'executed' && (args.briefing ?? '') !== record.execution.briefing) {
    corrupted(resultMessage, 'briefing does not match its delegation');
  }
  const status = record.kind === 'executed' ? record.result.status : 'rejected';
  if ((resultMessage.status === 'error') !== (status !== 'returned')) {
    corrupted(resultMessage, `message status ${resultMessage.status ?? 'success'} contradicts ${status}`);
  }
  if (record.kind === 'executed') {
    if (!resultMessage.id?.trim()) corrupted(resultMessage, 'missing execution message ID');
    const { result, execution } = record;
    const scope = result.delivery?.scope;
    if (scope && (result.delivery?.task !== execution.task || scope.runId !== metadata.runId
      || scope.delegationId !== execution.delegationId || scope.lane !== `capability:${execution.capability}`)) {
      corrupted(resultMessage, 'delivery scope does not match its delegation');
    }
  }
}

/**
 * A read-only view of settled Root tool pairs, including pre-execution rejections.
 * Root publishes one request followed by its receipt, then any Evidence.
 * A later dispatch can reuse the call ID, even in the same run.
 */
export function readCapabilityExecutionPairs(messages: readonly unknown[]) {
  return messages.flatMap((value, index) => {
    if (!value || !AIMessage.isInstance(value as BaseMessage)) return [];
    const callMessage = value as AIMessage;
    const invocation = readCapabilityExecutionCall(callMessage);
    if (!invocation) return [];
    const { call, metadata } = invocation;
    const resultMessage = messages[index + 1] as BaseMessage | undefined;
    if (!resultMessage || !ToolMessage.isInstance(resultMessage)
      || resultMessage.name !== call.name || resultMessage.tool_call_id !== call.id
      || getAgentMessageMetadata(resultMessage).lane || getAgentMessageRunId(resultMessage) !== metadata.runId) return [];
    const record = parseExecutionRecord(resultMessage);
    validateReceipt(call, metadata, resultMessage, record);
    return [{ call, metadata, callMessage, resultMessage, record }];
  });
}

/** Execution evidence excludes calls refused before execution. */
export function readCapabilityExecutions(messages: readonly unknown[]) {
  return executionsFromPairs(readCapabilityExecutionPairs(messages));
}

export function executionsFromPairs(pairs: ReturnType<typeof readCapabilityExecutionPairs>) {
  return pairs.flatMap(({ call, metadata, resultMessage, record }) => {
    if (record.kind !== 'executed') return [];
    const { execution, result } = record;
    return [{ call, metadata, messageId: resultMessage.id!, execution, result }];
  });
}

export function readDelegationDeliveries(messages: readonly unknown[]) {
  return readCapabilityExecutions(messages).flatMap(({ result }) => result.delivery ? [result.delivery] : []);
}
