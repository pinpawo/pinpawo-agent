import { projectPendingInterrupt } from '../conversation/pendingInterruptProjection';
import { readReplyResultReferences, sessionUsageMessages } from '../conversation/transcriptProjection';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import type { Deliverable } from '@pinpawo/agent-contracts';
import {
  createTokenUsageSnapshot,
  isGraphRecursionLimitError,
  isValidHumanReviewResume,
  isPublicConversationMessage,
  withInvalidReviewResponseNotice,
  readLatestProviderInputTokens,
  readMessagesTokenUsage,
  readMessageText,
  readReplyDeliverables,
  readPendingInterrupt,
  type PendingInterrupt,
  type SubagentToolOperationMetadata,
  type TokenUsageSnapshot,
} from '@pinpawo/pet-agent';
import type { AgentChannelSetup } from './agentChannel';
import type {
  InterruptResume,
  HostGraphEventStream,
  HostGraphService,
  HostGraphThreadState,
} from './agentGraphService';
import { collectThreadGarbage } from './agentGraphService';
import {
  agentSystemNoticeEvent,
  type AgentPlan,
  type AgentLocalAttachment,
  type AgentRuntimeEvent,
  type AgentOperationEvent,
} from '@pinpawo/agent-session';
import { AgentNoticeError } from './agentNoticeError';
import {
  type StreamToolsPayload,
} from './agentStreamEvents';
import { consumeRootStream, type RootStreamResult } from '../events/rootStreamEventAdapter';
import { createLocalChatHumanMessage } from '../agent/chatMessageInput';
import {
  currentPlansEqual,
} from '../conversation/currentPlanProjection';

const DEFAULT_CONTEXT_WINDOW_TOKENS = 32000;
const RECURSION_LIMIT_NOTICE = '本轮处理步数已达上限，未能在一轮内完成。已保留当前进度，可继续提交下一步让我接着推进。';

export type AgentSessionTurnResult =
  | { status: 'completed'; reply: string }
  /** The run is waiting on a pending interrupt of any kind. */
  | { status: 'waiting'; pendingInterrupt: PendingInterrupt }
  | { status: 'interrupted' };

export type AgentSessionTurnRequest =
  | {
      kind: 'user_message';
      requestId: string;
      message: string;
      attachments?: AgentLocalAttachment[];
      artifactReferences?: readonly Deliverable[];
    }
  | { kind: 'resume'; requestId: string; resume: InterruptResume };

export type AgentSessionTurnOptions = {
  request: AgentSessionTurnRequest;
  setup: AgentChannelSetup;
  graphService: Pick<HostGraphService, 'readThreadState' | 'stream'>;
  isCurrent: () => boolean;
  emitEvent: (event: AgentRuntimeEvent) => void;
  projectToolEvent?: (payload: StreamToolsPayload) => AgentOperationEvent | void;
  /**
   * Receives a delegation's `subagent_operations` announcement so the
   * caller's operation registry can join display metadata for
   * delegation-scoped toolkit tools.
   */
  acceptDelegationOperations?: (operations: Record<string, SubagentToolOperationMetadata>) => void;
  /**
   * Host admission hook for durable local attachments. It runs only after
   * pending-review checks and before graph invocation.
   */
  prepareUserMessage?: () => Promise<BaseMessage>;
  /** Host-only evidence from admission, never part of a client request. */
  reviewRunId?: string;
  onResumePreflightFailure?: () => void;
};

/**
 * Announce the interrupt the run is waiting on. The Host projects the kind's
 * payload onto the wire and carries the id; it does not decide what the
 * interface should do with either.
 */
function waitOnInterrupt(params: {
  pendingInterrupt: PendingInterrupt;
  requestId: string;
  usage?: TokenUsageSnapshot | null;
  emitEvent: (event: AgentRuntimeEvent) => void;
}): AgentSessionTurnResult {
  params.emitEvent({
    type: 'interrupt.requested',
    requestId: params.requestId,
    pendingInterrupt: projectPendingInterrupt(params.pendingInterrupt),
    ...(params.usage ? { usage: params.usage } : {}),
  });
  return { status: 'waiting', pendingInterrupt: params.pendingInterrupt };
}

function readMessageId(message: BaseMessage): string | null {
  return typeof message.id === 'string' && message.id.trim() ? message.id : null;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}

function messageFingerprint(message: BaseMessage): string {
  return safeJson([
    message._getType(),
    message.name ?? null,
    message.content,
  ]);
}

function buildInitialMessageIndex(messages: BaseMessage[]) {
  const ids = new Set<string>();
  const fingerprints = new Map<string, number>();
  for (const message of messages) {
    const id = readMessageId(message);
    if (id) {
      ids.add(id);
      continue;
    }
    const fingerprint = messageFingerprint(message);
    fingerprints.set(fingerprint, (fingerprints.get(fingerprint) ?? 0) + 1);
  }
  return { ids, fingerprints };
}

function readRunMessages(initialMessages: BaseMessage[], finalMessages: BaseMessage[]) {
  const initial = buildInitialMessageIndex(initialMessages);
  return finalMessages.filter((message) => {
    const id = readMessageId(message);
    if (id) {
      return !initial.ids.has(id);
    }

    const fingerprint = messageFingerprint(message);
    const count = initial.fingerprints.get(fingerprint) ?? 0;
    if (count > 0) {
      initial.fingerprints.set(fingerprint, count - 1);
      return false;
    }
    return true;
  });
}

function readRunTokenUsage(params: {
  initialMessages: BaseMessage[];
  finalMessages: BaseMessage[];
  contextWindow: number;
}) {
  const finalMessages = sessionUsageMessages(params.finalMessages);
  const runMessages = readRunMessages(sessionUsageMessages(params.initialMessages), finalMessages);
  return createTokenUsageSnapshot(
    readMessagesTokenUsage(runMessages),
    params.contextWindow,
    readLatestProviderInputTokens(finalMessages),
  );
}

export async function runAgentSessionTurn(
  options: AgentSessionTurnOptions,
): Promise<AgentSessionTurnResult> {
  const {
    request,
    setup,
    graphService,
    isCurrent,
    emitEvent,
    projectToolEvent,
    acceptDelegationOperations,
  } = options;
  const { requestId } = request;
  const isResumeRequest = request.kind === 'resume';
  const message = request.kind === 'user_message' ? request.message : '';
  const attachments = request.kind === 'user_message'
    ? request.attachments ?? []
    : [];

  let initialThreadState: HostGraphThreadState;
  try {
    initialThreadState = await graphService.readThreadState(setup);
  } catch (error) {
    if (isResumeRequest) options.onResumePreflightFailure?.();
    throw error;
  }
  if (!isCurrent()) {
    return { status: 'interrupted' };
  }

  if (
    initialThreadState.pendingInterrupt
    && !isResumeRequest
  ) {
    // A newly dispatched input must never claim another turn's existing pause.
    if (setup.runOrigin?.kind === 'dispatch') throw new Error('Dispatch cannot claim another run’s pending review.');
    // A review holds a tool call open; ordinary input cannot bypass it.
    if (message.trim() || attachments.length > 0 || request.artifactReferences?.length) {
      emitEvent(agentSystemNoticeEvent(requestId, { code: 'review_pending_input_not_sent' }));
    }
    return waitOnInterrupt({
      pendingInterrupt: initialThreadState.pendingInterrupt,
      requestId,
      emitEvent,
    });
  }

  if (isResumeRequest && (!initialThreadState.acceptsResume ||
    (options.reviewRunId && (options.reviewRunId !== initialThreadState.runId ||
      initialThreadState.pendingInterrupt?.interruptId !== request.resume.interruptId)))) {
    options.onResumePreflightFailure?.();
    throw new AgentNoticeError({ code: 'interrupt_closed' });
  }

  if (request.kind === 'resume'
    && initialThreadState.pendingInterrupt?.interruptId === request.resume.interruptId
    && !isValidHumanReviewResume(request.resume.value)) {
    // LangGraph records an addressed resume map before the interrupt consumes
    // and validates it. Reject malformed input before constructing that map;
    // the Runtime owns its schema and the existing invalid-decision view.
    return waitOnInterrupt({
      pendingInterrupt: withInvalidReviewResponseNotice(initialThreadState.pendingInterrupt),
      requestId,
      emitEvent,
    });
  }

  // The reply stays structured all the way down; the LangGraph `Command` is
  // built inside the graph service's adapter boundary.
  const resume = request.kind === 'resume' ? request.resume : undefined;
  if (!isResumeRequest) {
    const userMessage = options.prepareUserMessage
      ? await options.prepareUserMessage()
      : createLocalChatHumanMessage(message, attachments);
    setup.input.messages = [
      ...setup.input.messages.slice(0, -1),
      userMessage,
    ];
  }

  const contextWindow = setup.graphConfig.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  const streamResult: RootStreamResult = { messages: [], interrupts: null, visibleReply: null };
  let emittedPlan: AgentPlan | null = null;
  const emitCurrentPlan = (plan: AgentPlan | null) => {
    if (currentPlansEqual(emittedPlan, plan)) return;
    emittedPlan = plan;
    emitEvent({
      type: 'plan.updated',
      requestId,
      plan,
    });
  };
  emitCurrentPlan(initialThreadState.currentPlan ?? null);
  let latestSessionUsage: TokenUsageSnapshot | undefined;
  let run: HostGraphEventStream | null = null;
  try {
    run = await graphService.stream(setup, resume, usage => {
      if (!isCurrent()) return;
      latestSessionUsage = usage;
      emitEvent({ type: 'usage.updated', requestId, usage: { ...usage, scope: 'session' } });
    });
    await consumeRootStream(run, {
      requestId, isCurrent, emitEvent, projectToolEvent, acceptDelegationOperations, onPlan: emitCurrentPlan,
    }, streamResult);
  } catch (error) {
    // The orchestrator graph's hard recursion breaker fired — the run did not
    // converge within its step budget. Degrade to the same graceful "待续跑"
    // outcome as the soft run-iteration guard instead of surfacing a raw
    // GraphRecursionError as a chat error. #275/P6.
    if (!isGraphRecursionLimitError(error)) {
      throw error;
    }
    if (!isCurrent()) {
      return { status: 'interrupted' };
    }
    // A graceful limit notice is not proof of an approval being consumed.
    // Reconcile a resume with the native pause before reporting completion.
    if (isResumeRequest) {
      const { pendingInterrupt } = await graphService.readThreadState(setup);
      if (!isCurrent()) return { status: 'interrupted' };
      if (pendingInterrupt) return waitOnInterrupt({ pendingInterrupt, requestId, emitEvent });
    }
    const visibleReply = streamResult.visibleReply?.text.trim();
    const reply = visibleReply || RECURSION_LIMIT_NOTICE;
    const replyMessageId = streamResult.visibleReply?.messageId ?? requestId;
    if (!visibleReply) {
      emitEvent({
        type: 'message.delta',
        requestId,
        messageId: replyMessageId,
        role: 'assistant',
        text: reply,
      });
    }
    emitEvent({
      type: 'message.completed',
      requestId,
      messageId: replyMessageId,
      role: 'assistant',
      text: reply,
    });
    return { status: 'completed', reply };
  } finally {
    if (run) {
      // Checkpoints pruned during the run leave their objects behind; reclaim
      // them now rather than at the next Host start. Never fails the run.
      await collectThreadGarbage(setup).catch((error: unknown) => {
        console.warn(`[chat-host] checkpoint garbage collection failed requestId=${requestId}`, error);
      });
    }
  }

  if (!isCurrent()) {
    return { status: 'interrupted' };
  }

  const finalThreadState = await graphService.readThreadState(setup);
  if (!isCurrent()) {
    return { status: 'interrupted' };
  }
  emitCurrentPlan(finalThreadState.currentPlan ?? null);

  const { messages: finalMessages, interrupts, visibleReply } = streamResult;
  const finalUsage = finalThreadState.sessionTokenUsage ?? latestSessionUsage ?? readRunTokenUsage({
    initialMessages: initialThreadState.messages,
    finalMessages: finalThreadState.messages.length > 0 ? finalThreadState.messages : finalMessages,
    contextWindow,
  });
  const pendingInterrupt = finalThreadState.pendingInterrupt
    ?? (interrupts && readPendingInterrupt({ tasks: [{ interrupts }] }));
  if (pendingInterrupt) {
    // A native review remains pending until its explicit approval response.
    return waitOnInterrupt({
      pendingInterrupt,
      requestId,
      usage: finalUsage,
      emitEvent,
    });
  }

  // Only new public AI text can become a conversation reply. Tool results,
  // private lanes and an old checkpoint reply are not publishable fallbacks.
  const finalMessage = finalMessages.at(-1) ?? finalThreadState.messages.at(-1);
  const isOldMessage = finalMessage && initialThreadState.messages.some(message =>
    message === finalMessage || (!!message.id && message.id === finalMessage.id));
  const finalReply = finalMessage && AIMessage.isInstance(finalMessage)
    && !finalMessage.tool_calls?.length && isPublicConversationMessage(finalMessage) && !isOldMessage
    ? readMessageText(finalMessage) : '';
  // FileSaver reloads different objects. Resolve the same reply by stable ID
  // inside the checkpoint collection before projecting its preceding deliveries.
  const checkpointReply = finalThreadState.messages.find(message =>
    message === finalMessage || (!!finalMessage?.id && message.id === finalMessage.id));
  emitEvent({
    type: 'message.completed',
    requestId,
    messageId: visibleReply?.messageId ?? (finalReply && finalMessage ? readMessageId(finalMessage) : null) ?? requestId,
    role: 'assistant',
    text: finalReply,
    resultReferences: finalReply ? readReplyResultReferences(
      checkpointReply ? finalThreadState.messages : finalMessages,
      checkpointReply ?? finalMessage,
    ) : [],
    ...(finalReply ? { deliverables: readReplyDeliverables(checkpointReply ?? finalMessage) } : {}),
    ...(finalUsage ? { usage: finalUsage } : {}),
  });

  return { status: 'completed', reply: finalReply };
}

