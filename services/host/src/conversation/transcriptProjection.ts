import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import {
  getAgentMessageLane,
  getAgentMessageRunId,
  isCapabilityMessageLane,
  mainConversationMessages,
  readCapabilityExecutions,
  readAgentMessageCreatedAt,
  readLatestProviderInputTokens,
  readMessagesTokenUsage,
  readReplyDeliverables,
  type TokenUsageSnapshot,
} from '@pinpawo/pet-agent';
import type { AgentInputModality, AgentMessageToolCall, AgentResultReference } from '@pinpawo/agent-session';
import type { Deliverable } from '@pinpawo/agent-contracts';
import { isDisplayConversationMessage, OpenSessionCalls, readSessionMessage } from './sessionMessages';

/**
 * Transcript projection for the interface.
 *
 * Everything here takes checkpoint messages and nothing else: these functions
 * hold no session state and decide nothing about execution. They turn a
 * transcript into what a screen shows — which is why they belong to
 * Conversation rather than to the session registry they used to live in.
 */

export type TuiCheckpointMessage = {
  /** The checkpoint message id; live events name the same message by it. */
  id?: string;
  role: 'user' | 'assistant';
  resultReferences?: AgentResultReference[];
  deliverables?: Deliverable[];
  /** Tools Root called in this main message; `running` means no result is checkpointed yet. */
  toolCalls?: AgentMessageToolCall[];
  /** The orchestrator run that wrote this message, as stamped by the runtime. */
  runId?: string;
  text: string;
  createdAt?: string;
};

/** Aggregate provider usage for one session's transcript. */
export type TuiCheckpointTokenUsage = (TokenUsageSnapshot & { scope: 'session' }) | null;

export function readTuiCheckpointMessages(messages: BaseMessage[]): TuiCheckpointMessage[] {
  const openToolCalls = new OpenSessionCalls<AgentMessageToolCall>();
  // Main keeps original receipts after compaction. Restrict validation to the
  // reply's own run to avoid scanning the entire session for each reply.
  const byRun = new Map<string, BaseMessage[]>();
  return messages.flatMap<TuiCheckpointMessage>((message) => {
    const runId = getAgentMessageRunId(message);
    if (runId) {
      const run = byRun.get(runId);
      if (run) run.push(message);
      else byRun.set(runId, [message]);
    }
    const source = readSessionMessage(message);
    if (!source) return [];
    if (source.role === 'tool') {
      const call = openToolCalls.take(message, source.callId);
      if (call) Object.assign(call, source.settlement);
      return [];
    }
    const { text } = source;
    const toolCalls = source.toolCalls?.map(call => ({ ...call, status: 'running' as const })) ?? [];
    for (const call of toolCalls) openToolCalls.open(message, call.id, call);
    if (!text && !toolCalls.length) {
      return [];
    }
    const createdAt = readAgentMessageCreatedAt(message);
    const reply = AIMessage.isInstance(message) && !message.tool_calls?.length;
    const resultReferences = reply && runId ? readReplyResultReferences(byRun.get(runId)!, message) : [];
    const deliverables = reply ? readReplyDeliverables(message) : [];
    return [{
      ...(message.id ? { id: message.id } : {}),
      role: source.role,
      text,
      ...(resultReferences.length ? { resultReferences } : {}),
      ...(deliverables.length ? { deliverables } : {}),
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(runId ? { runId } : {}),
      ...(createdAt ? { createdAt } : {}),
    }];
  });
}

/**
 * Input modalities the transcript actually contains. Derived from checkpoint
 * messages rather than recorded as tools run: the image blocks are the fact,
 * so nothing has to report back up to the host to keep a separate ledger in
 * sync — and a session repaired or rolled back stays consistent for free.
 */
export function readTuiCheckpointInputModalities(
  messages: BaseMessage[],
): AgentInputModality[] {
  const hasImage = messages.some(message => isDisplayConversationMessage(message)
    && message.contentBlocks.some(block => block.type === 'image'));
  return hasImage ? ['text', 'image'] : ['text'];
}

/** Root receipts already record the usage for their Worker invocations. */
export function sessionUsageMessages(messages: BaseMessage[]) {
  return messages.filter(message => !isCapabilityMessageLane(getAgentMessageLane(message)));
}

export function readTuiCheckpointTokenUsage(
  messages: BaseMessage[],
): TuiCheckpointTokenUsage {
  const usage = readMessagesTokenUsage(sessionUsageMessages(messages));
  const latestInputTokens = readLatestProviderInputTokens(mainConversationMessages(messages));
  return usage
    ? {
        ...usage,
        ...(latestInputTokens !== null
          ? { latestInputTokens }
          : {}),
        incomplete: true,
        source: 'provider',
        scope: 'session',
      }
    : null;
}

export function summarizeTuiCheckpointMessages(
  messages: TuiCheckpointMessage[],
  updatedAt = new Date().toISOString(),
) {
  const titleSource = messages.find((message) => message.role === 'user' && message.text.trim())
    ?? messages.find((message) => message.text.trim());
  const title = titleSource
    ? titleSource.text.replace(/\s+/g, ' ').trim().slice(0, 60)
    : '空会话';
  return {
    title,
    messageCount: messages.length,
    updatedAt,
  };
}

/** Reference the main receipts that returned a delivery before this reply in the same run. */
export function readReplyResultReferences(messages: BaseMessage[], reply: BaseMessage | undefined): AgentResultReference[] {
  if (!reply) return [];
  const runId = getAgentMessageRunId(reply);
  if (!runId) return [];
  const index = messages.indexOf(reply);
  if (index < 0) return [];
  return readCapabilityExecutions(messages.slice(0, index)).flatMap(({ messageId, metadata, result }) =>
    metadata.runId === runId && result.status === 'returned' && result.delivery
      ? [{ id: messageId, title: result.delivery.task, text: result.delivery.text }] : []);
}
