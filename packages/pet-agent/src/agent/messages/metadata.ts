import { AIMessage, type BaseMessage, HumanMessage } from '@langchain/core/messages';

export type CapabilityMessageLane = `capability:${string}`;

export type DelegationMessageScope = {
  lane: CapabilityMessageLane;
  runId: string;
  delegationId: string;
};

export type AgentMessageMetadata = Record<string, unknown>;

export const ENTRY_ROUTING_LANE = 'entry_routing';
export const GOAL_LANE = 'goal';
export const SUPERVISOR_LANE = 'supervisor';
export const EVIDENCE_LANE = 'evidence';
export const DELEGATE_CAPABILITY_TOOL_NAME = 'delegate_capability';

export function getAgentMessageMetadata(message: BaseMessage): AgentMessageMetadata {
  const pinpawo = message.additional_kwargs?.pinpawo;
  return pinpawo && typeof pinpawo === 'object'
    ? pinpawo as AgentMessageMetadata
    : {};
}

/** Only the Supervisor context renders saved references.
 * A restored AIMessage also stores its original arguments in lc_kwargs. */
export function withoutDeliveryReferences(message: BaseMessage): BaseMessage {
  if (!AIMessage.isInstance(message)) return message;
  const { deliveryReferences, ...pinpawo } = getAgentMessageMetadata(message);
  if (deliveryReferences === undefined) return message;
  return new AIMessage({
    id: message.id, name: message.name, content: message.content,
    additional_kwargs: { ...message.additional_kwargs, pinpawo },
  });
}

export function setAgentMessageMetadata(
  message: BaseMessage,
  patch: AgentMessageMetadata,
) {
  message.additional_kwargs = {
    ...message.additional_kwargs,
    pinpawo: { ...getAgentMessageMetadata(message), ...patch },
  };
  return message;
}

/** One accepted interpretation per run. Keep the original user message untouched. */
export function createEntryGoal(runId: string, goal: string) {
  return setAgentMessageMetadata(new HumanMessage({ id: `goal:${runId}`, content: goal }), {
    lane: GOAL_LANE, source: 'entry', runId, synthetic: true,
  });
}

/** Link native user-message content to its tool receipt for model-input ordering. */
export function markToolResultAttachment(message: HumanMessage, toolCallId: string): HumanMessage {
  if (!toolCallId.trim()) throw new Error('A tool-result attachment requires a nonblank tool call ID.');
  setAgentMessageMetadata(message, { toolResultAttachmentCallId: toolCallId });
  return message;
}

export function getAgentMessageLane(message: BaseMessage): string | null {
  const lane = getAgentMessageMetadata(message).lane;
  return typeof lane === 'string' ? lane : null;
}

export function isEntryRoutingMessage(message: BaseMessage): boolean {
  return getAgentMessageLane(message) === ENTRY_ROUTING_LANE;
}

/**
 * Runtime bookkeeping, such as a context compaction summary: it stays in the
 * main history the model reads but is never part of the visible conversation.
 */
export function isSyntheticAgentMessage(message: BaseMessage): boolean {
  return getAgentMessageMetadata(message).synthetic === true;
}

export function isSummarizedMessage(message: BaseMessage): boolean {
  return getAgentMessageMetadata(message).compaction === 'summarized';
}

export function isCapabilityMessageLane(
  lane: string | null,
): lane is CapabilityMessageLane {
  return Boolean(lane?.startsWith('capability:'));
}

export function getAgentMessageDelegationId(message: BaseMessage): string | null {
  const delegationId = getAgentMessageMetadata(message).delegationId;
  return typeof delegationId === 'string' && delegationId.trim()
    ? delegationId
    : null;
}

export function getAgentMessageRunId(message: BaseMessage): string | null {
  const runId = getAgentMessageMetadata(message).runId;
  return typeof runId === 'string' && runId.trim() ? runId : null;
}

export function getAgentMessageDelegationScope(
  message: BaseMessage,
): DelegationMessageScope | null {
  const lane = getAgentMessageLane(message);
  if (!isCapabilityMessageLane(lane)) return null;
  const runId = getAgentMessageRunId(message);
  const delegationId = getAgentMessageDelegationId(message);
  return runId && delegationId
    ? { lane, runId, delegationId }
    : null;
}

export function setAgentMessageDelegationScope(
  message: BaseMessage,
  scope: DelegationMessageScope,
) {
  return setAgentMessageMetadata(message, {
    lane: scope.lane,
    runId: scope.runId,
    delegationId: scope.delegationId,
  });
}

export function delegationMessageScopesEqual(
  left: DelegationMessageScope,
  right: DelegationMessageScope,
) {
  return left.lane === right.lane
    && left.runId === right.runId
    && left.delegationId === right.delegationId;
}

export function belongsToDelegation(message: BaseMessage, scope: DelegationMessageScope) {
  const owner = getAgentMessageDelegationScope(message);
  return owner !== null && delegationMessageScopesEqual(owner, scope);
}

export function stampAgentMessageCreatedAt(
  message: BaseMessage,
  createdAt = new Date().toISOString(),
) {
  return setAgentMessageMetadata(message, { createdAt });
}

export function readAgentMessageCreatedAt(message: BaseMessage): string | null {
  const createdAt = getAgentMessageMetadata(message).createdAt;
  return typeof createdAt === 'string' && createdAt.trim() ? createdAt : null;
}
