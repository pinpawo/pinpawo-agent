import type { PendingInterrupt } from '@pinpawo/pet-agent';
import type { HostTurnOutcome, ReviewAdmissionOptions } from '../host/contracts';
import { loadAgentContext } from '../contextLoader';
import {
  type ChatRequestMessage,
  type InterruptResumeMessage,
  type RunInterruptMessage,
} from '../wire/protocol';
import { projectPendingInterrupt } from '../conversation/pendingInterruptProjection';
import {
  InitialStateReadError,
  runAgentSessionTurn,
  type AgentSessionTurnRequest,
} from './chatSessionAdapter';
import {
  configureInflightOperationRegistry,
  overlayInflightDelegationOperations,
  type InflightOperationRun,
} from '../inflightOperationRun';
import { InflightRequestController } from '../inflightRequestController';
import { projectToolOperationEvent } from '../serverOperationEvents';
import { HostGraphService } from './agentGraphService';
import {
  ServerTuiSessionService,
  type ActivePendingInterrupt,
} from '../session/serverTuiSessions';
import type { TuiSessionRecord } from '../session/tuiSessionRegistry';
import type { ServerDeps } from '../serverTypes';
import { createOperationRegistryForAgentSetup } from '../runtimeOperationRegistry';
import {
  resolveHumanReviewAnswer,
  type HumanReviewResolutionSource,
} from '../pendingHumanReviewInterrupt';
import {
  agentErrorEvent,
  type AgentErrorNotice,
  type AgentRuntimeEvent,
  type PendingInterruptProjection,
} from '@pinpawo/agent-session';
import { AgentNoticeError } from './agentNoticeError';
import {
  classifyAgentRunFailure,
  fatalAgentRunNotice,
} from './agentRunFailure';
import { sendAgentSessionPeerEvent, type ServerPeer } from '../wire/peer';
import { ThreadInvocationCoordinator } from '../threadInvocationCoordinator';
import { describeAgentError } from './errorDiagnostics';
import type { Deliverable } from '@pinpawo/agent-contracts';
import { createArtifactChatHumanMessage } from './artifactImageInput';

type InflightRequest = InflightOperationRun;

type ChatTurnRequest = AgentSessionTurnRequest;
type RunAgentSessionTurn = typeof runAgentSessionTurn;
type ChatTurnSource =
  | { type: 'chat_request' }
  | { type: 'host_turn' }
  | HumanReviewResolutionSource;

export type { HostTurnOutcome } from '../host/contracts';

/** Observe an already validated review. */
export type RunReviewTurn = (
  session: ChatTurnTarget,
  request: Extract<ChatTurnRequest, { kind: 'resume' }>,
  run: (runner?: RunAgentSessionTurn) => Promise<HostTurnOutcome>,
  admission?: ReviewAdmissionOptions,
) => Promise<HostTurnOutcome>;

/** A Session resolved at the Host boundary, before loading or running the graph. */
export type ChatTurnTarget = TuiSessionRecord;

export type PendingInterruptSnapshot = {
  sessionId?: string;
  pendingInterrupt: PendingInterruptProjection;
};

export function isToolProtocolHistoryError(value: unknown): boolean {
  const text = value instanceof Error
    ? `${value.name}\n${value.message}\n${value.stack ?? ''}`
    : String(value ?? '');
  return text.includes('INVALID_TOOL_RESULTS')
    || text.includes("An assistant message with 'tool_calls' must be followed by tool messages")
    || text.includes('insufficient tool messages following tool_calls message');
}

export class ServerChatHandler {
  private readonly graphService: HostGraphService;
  private readonly tuiSessions: ServerTuiSessionService;
  private readonly inflightRequests: InflightRequestController<ServerPeer>;
  private readonly loadContext: typeof loadAgentContext;
  private readonly runAgentTurn: RunAgentSessionTurn;
  private readonly runReviewTurn?: RunReviewTurn;
  private readonly publishRuntimeEvent: (
    origin: ServerPeer,
    event: AgentRuntimeEvent,
  ) => void;
  private readonly interruptHostRun?: (requestId: string) => boolean;
  private readonly threadInvocations = new ThreadInvocationCoordinator();
  // A submitted interrupt is no longer an actionable card, even if a failed
  // continuation leaves its native checkpoint intact.
  private readonly acceptedReviews = new Map<string, string>();
  private closed = false;

  constructor(options: {
    graphService: HostGraphService;
    tuiSessions: ServerTuiSessionService;
    inflightRequests: InflightRequestController<ServerPeer>;
    loadContext?: typeof loadAgentContext;
    runAgentTurn?: RunAgentSessionTurn;
    runReviewTurn?: RunReviewTurn;
    publishRuntimeEvent?: (
      origin: ServerPeer,
      event: AgentRuntimeEvent,
    ) => void;
    interruptHostRun?: (requestId: string) => boolean;
  }) {
    this.graphService = options.graphService;
    this.tuiSessions = options.tuiSessions;
    this.inflightRequests = options.inflightRequests;
    this.loadContext = options.loadContext ?? loadAgentContext;
    this.runAgentTurn = options.runAgentTurn ?? runAgentSessionTurn;
    this.runReviewTurn = options.runReviewTurn;
    this.publishRuntimeEvent = options.publishRuntimeEvent
      ?? ((peer, event) => {
        sendAgentSessionPeerEvent(peer, event);
      });
    this.interruptHostRun = options.interruptHostRun;
  }

  close(): void {
    this.closed = true;
  }

  buildPendingInterruptSnapshot(
    _deps: ServerDeps,
    pending: ActivePendingInterrupt | null,
  ): PendingInterruptSnapshot | null {
    if (!pending || this.acceptedReviews.get(pending.sessionId) === pending.interruptId) {
      return null;
    }
    return {
      sessionId: pending.sessionId,
      pendingInterrupt: projectPendingInterrupt(pending),
    };
  }

  private sendClosedReviewError(peer: ServerPeer, requestId: string) {
    sendAgentSessionPeerEvent(peer, agentErrorEvent(requestId, { code: 'interrupt_closed' }));
  }

  async handleChatRequest(
    peer: ServerPeer,
    msg: ChatRequestMessage,
    deps: ServerDeps,
  ) {
    await this.runChatRequest(peer, {
      kind: 'user_message',
      requestId: msg.requestId,
      message: msg.message,
      ...(msg.attachments ? { attachments: msg.attachments } : {}),
    }, deps, { type: 'chat_request' });
  }

  /**
   * The one resume entry point. Identity is checked here; the value belongs to
   * the interrupt's kind. A review's value is validated against the
   * authoritative checkpoint first, because a malformed decision would leave a
   * tool call unanswered.
   *
   * With a target, the interrupt is read from and resumed in that session's
   * own thread; the active session is neither read nor changed.
   */
  async handleInterruptResume(
    peer: ServerPeer,
    msg: InterruptResumeMessage,
    deps: ServerDeps,
    target?: ChatTurnTarget,
    onReceipt?: (error?: string) => void,
    admission?: ReviewAdmissionOptions,
  ) {
    const session = target ?? this.tuiSessions.getActiveSession(deps.petId);
    let pending: Awaited<ReturnType<ServerTuiSessionService['readSessionPendingInterrupt']>>;
    try {
      pending = await this.tuiSessions.readSessionPendingInterrupt(deps, session);
    } catch (error) {
      // The HTTP caller still owns a failure before its receipt. The wire
      // caller has already sent the request and needs its terminal event.
      if (onReceipt) throw error;
      console.error('[chat-host] failed to read pending review:', error);
      sendAgentSessionPeerEvent(peer, {
        type: 'error',
        requestId: msg.requestId,
        message: 'Could not read the pending review. Your decision was not applied.',
      });
      return;
    }
    if (!pending || pending.interruptId !== msg.interruptId
      || this.acceptedReviews.get(session.id) === msg.interruptId) {
      if (onReceipt) onReceipt('This review is no longer current.');
      else this.sendClosedReviewError(peer, msg.requestId);
      return;
    }
    const answer = resolveHumanReviewAnswer(pending.payload.reviews, msg.value);
    if ('code' in answer) {
      if (onReceipt) onReceipt('The decision does not match the current review.');
      else if (answer.code === 'interrupt_closed') this.sendClosedReviewError(peer, msg.requestId);
      else this.publishRuntimeEvent(peer, agentErrorEvent(msg.requestId, { code: answer.code }));
      return;
    }
    // Only the implicit target must still be selected.
    if (!target && this.tuiSessions.peekActiveSessionId(deps.petId) !== session.id) {
      sendAgentSessionPeerEvent(peer, agentErrorEvent(msg.requestId, { code: 'interrupt_wrong_session' }));
      return;
    }
    if (this.closed && onReceipt) throw new Error('Host is closing.');
    if (!peer.isConnected()) return;

    const request = {
      kind: 'resume' as const,
      requestId: msg.requestId,
      resume: { interruptId: pending.interruptId, value: answer.resume },
    };
    const run = (runner?: RunAgentSessionTurn) =>
      this.runChatRequest(peer, request, deps, answer.source, session, runner, !target, onReceipt);
    if (this.runReviewTurn) await this.runReviewTurn(session, request, run, admission);
    else if (admission) throw new Error('Review observation is unavailable.');
    else await run();
  }

  /**
   * A Host-initiated turn. It runs through
   * the same pipeline as a chat request; it only has no client to answer, so
   * the outcome is returned instead of being reported to a requester.
   */
  async runHostTurn(
    peer: ServerPeer,
    turn: { requestId: string; message: string; artifactReferences?: readonly Deliverable[]; runAgentTurn?: RunAgentSessionTurn },
    deps: ServerDeps,
    target?: ChatTurnTarget,
  ): Promise<HostTurnOutcome> {
    return this.runChatRequest(peer, {
      kind: 'user_message',
      requestId: turn.requestId,
      message: turn.message,
      ...(turn.artifactReferences ? { artifactReferences: turn.artifactReferences } : {}),
    }, deps, { type: 'host_turn' }, target, turn.runAgentTurn);
  }

  async handleRunInterrupt(
    peer: ServerPeer,
    msg: RunInterruptMessage,
    deps: ServerDeps,
  ) {
    const inflight = this.inflightRequests.interrupt(peer, { requestId: msg.requestId });
    if (inflight) {
      return inflight;
    }
    if (this.interruptHostRun?.(msg.requestId)) {
      peer.send({
        type: 'interrupting',
        requestId: msg.requestId,
        message: 'interrupting',
      });
      return { requestId: msg.requestId };
    }
    // No run is in flight, so the run already settled into an interrupt before
    // the interface observed it. Re-announce that interrupt and stop: the Host
    // must not turn a stop request into a resume decision on the person's
    // behalf. The interface reconciles and the person acts on what is pending.
    const pending = await this.tuiSessions.readActivePendingInterrupt(deps);
    const snapshot = pending
      ? this.buildPendingInterruptSnapshot(deps, pending)
      : null;
    if (snapshot) {
      this.publishRuntimeEvent(peer, {
        type: 'interrupt.requested',
        requestId: msg.requestId,
        pendingInterrupt: snapshot.pendingInterrupt,
      });
    }
    return null;
  }

  private async runChatRequest(
    peer: ServerPeer,
    request: ChatTurnRequest,
    deps: ServerDeps,
    source: ChatTurnSource,
    target?: ChatTurnTarget,
    runAgentTurn = this.runAgentTurn,
    allowHistoryRecovery = !target,
    onReceipt?: () => void,
  ): Promise<HostTurnOutcome> {
    // Resume validation awaits checkpoint reads before registering an inflight
    // run. Close may already have aborted every registered run in that gap.
    // Fence this final admission synchronously; an unstarted review stays pending.
    if (this.closed) {
      if (onReceipt) throw new Error('Host is closing.');
      return { outcome: 'interrupted' };
    }
    const { requestId } = request;
    const message = request.kind === 'user_message' ? request.message : '';

    if (source.type === 'chat_request' || source.type === 'host_turn') {
      console.log(`[chat-host] ${source.type} requestId=${requestId} message="${message.slice(0, 80)}"`);
    } else if (source.type === 'review_decision') {
      console.log(
        `[chat-host] review decision requestId=${requestId} `
        + `interactionId=${source.interactionId} option=${source.selectedOptionId}`
        + (source.decisionCount ? ` decisions=${source.decisionCount}` : ''),
      );
    } else {
      console.log(
        `[chat-host] review cancel requestId=${requestId} `
        + `interactionId=${source.interactionId} action=cancel`,
      );
    }
    const threadId = target?.threadId ?? this.tuiSessions.getChatThreadId(deps.petId);
    const sessionId = target?.id ?? this.tuiSessions.getActiveSessionId(deps.petId);
    const wasSubmitted = (interruptId: string) => this.acceptedReviews.get(sessionId) === interruptId;
    const refreshSummary = () => target
      ? this.tuiSessions.refreshSessionSummary(deps, target)
      : this.tuiSessions.refreshActiveSessionSummary(deps);
    const inflight = this.inflightRequests.start(peer, requestId);
    const { controller } = inflight;
    const invocation = this.threadInvocations.enqueue({
      threadId,
      requestId,
      signal: controller.signal,
      abort: () => controller.abort(),
    });
    const isCurrent = invocation.isCurrent;
    let runStarted = false;
    let turnSetup: ReturnType<ServerTuiSessionService['buildChatSetup']> | undefined;

    const finishInterrupted = (pending?: PendingInterrupt | null): HostTurnOutcome => {
      this.inflightRequests.finish(peer, inflight, 'interrupted');
      this.inflightRequests.clear(peer, inflight);
      if (runStarted) {
        this.publishRuntimeEvent(peer, { type: 'run.interrupted', requestId, message: 'Run interrupted.' });
      }
      return { outcome: 'interrupted', ...(pending !== undefined && {
        pendingInterrupt: pending ? projectPendingInterrupt(pending) : null,
      }) };
    };

    const finishWaiting = async (pending: PendingInterrupt, announce = false): Promise<HostTurnOutcome> => {
      const pendingInterrupt = projectPendingInterrupt(pending);
      // The form owns the next decision before any asynchronous summary work.
      this.inflightRequests.finish(peer, inflight, 'interrupted');
      this.inflightRequests.clear(peer, inflight);
      if (announce) this.publishRuntimeEvent(peer, { type: 'interrupt.requested', requestId, pendingInterrupt });
      await refreshSummary();
      return { outcome: 'waiting', pendingInterrupt };
    };

    /**
     * The one failure path for this request: a run that threw, and a
     * cancellation whose settlement could not complete. Both leave work in an
     * unknown state, so neither is reported as a clean interruption.
     */
    const reportFailure = async (
      err: unknown,
      isStillCurrent: boolean,
      pendingInterrupt?: PendingInterruptProjection | null,
    ): Promise<Extract<HostTurnOutcome, { error: unknown }>> => {
      this.inflightRequests.finish(peer, inflight, 'failed', err);
      this.inflightRequests.clear(peer, inflight);
      const diagnostics = describeAgentError(err);
      console.error(
        '[chat-host] chat error:',
        err instanceof Error ? (err.stack ?? err.message) : err,
        JSON.stringify({ requestId, diagnostics }),
      );
      // A history the provider rejects is switched away from, never deleted: the old
      // session stays in the list. Exact-session turns never switch the TUI.
      const detail = err instanceof Error ? err.message : 'internal error';
      let protocolRecovery: AgentErrorNotice | null = null;
      if (allowHistoryRecovery && isToolProtocolHistoryError(err)) {
        try {
          this.tuiSessions.createNewSession(deps.petId);
          protocolRecovery = { code: 'history_rejected_session_switched', params: { detail } };
          console.warn(`[chat-host] started a new TUI chat session after tool protocol error requestId=${requestId}`);
        } catch (switchError) {
          const reason = switchError instanceof Error ? switchError.message : String(switchError);
          protocolRecovery = { code: 'history_rejected_switch_failed', params: { detail, reason } };
          console.warn('[chat-host] failed to start a new TUI chat session after tool protocol error:', reason);
        }
      }
      const failure = classifyAgentRunFailure(err);
      if (isStillCurrent) {
        const notice = protocolRecovery
          ?? (failure.kind === 'fatal' ? fatalAgentRunNotice(failure) : null)
          ?? (err instanceof AgentNoticeError ? err.notice : null);
        this.publishRuntimeEvent(peer, notice
          ? agentErrorEvent(requestId, notice, { diagnostics })
          : { type: 'error', requestId, message: detail, diagnostics });
      }
      return { outcome: failure.kind === 'fatal' ? 'fatal_failed' : 'failed', error: err, pendingInterrupt };
    };

    // Only an explicit Stop or a validated form cancellation closes the graph.
    // A disconnect or shutdown can leave a real review for the next client.
    const settleCancellation = async (expectedForm?: string): Promise<HostTurnOutcome> => {
      if (!turnSetup) return finishInterrupted();
      try {
        let pending: PendingInterrupt | null = null;
        if (inflight.stopRequested || source.type === 'review_cancel') {
          // Stop during context loading precedes the adapter's identity check.
          if (expectedForm) {
            const current = await this.graphService.settleAbortedRun(turnSetup);
            if (!current) return finishInterrupted();
            if (current.interruptId !== expectedForm) return await finishWaiting(current, true);
          }
          const plan = await this.graphService.endRun(turnSetup);
          if (plan && !invocation.isSuperseded()) this.publishRuntimeEvent(peer, { type: 'plan.updated', requestId, plan });
        } else {
          pending = await this.graphService.settleAbortedRun(turnSetup);
        }
        const usage = this.graphService.readSessionTokenUsage?.(turnSetup);
        if (usage && !invocation.isSuperseded()) {
          this.publishRuntimeEvent(peer, { type: 'usage.updated', requestId, usage });
        }
        return pending && !wasSubmitted(pending.interruptId)
          ? await finishWaiting(pending, true) : finishInterrupted(pending);
      } catch (error) {
        const failure = await reportFailure(error, runStarted && !invocation.isSuperseded());
        return { ...failure, settlementFailed: true };
      }
    };

    try {
      await invocation.waitForTurn();
      if (!isCurrent()) return finishInterrupted();
      if (request.kind === 'resume') {
        // A disconnect before acceptance leaves the review for the next client.
        if (!peer.isConnected()) return finishInterrupted();
        this.inflightRequests.keepOnDisconnect(inflight);
        this.acceptedReviews.set(sessionId, request.resume.interruptId);
        onReceipt?.();
      }
      // The same run.started event is the client's acknowledgement of a
      // validated, admitted resume. No optimistic approval state is needed.
      this.publishRuntimeEvent(peer, {
        type: 'run.started',
        requestId,
        initiator: source.type === 'host_turn' ? 'host' : 'client',
        ...(request.kind === 'user_message'
          ? { input: { role: 'user', text: request.message } as const }
          : {}),
      });
      runStarted = true;
      const ctx = await this.loadContext(deps.petId);
      const setup = turnSetup = this.tuiSessions.buildChatSetup(deps, ctx, threadId);
      if (!isCurrent()) {
        if (request.kind !== 'resume' || !inflight.stopRequested) return finishInterrupted();
        return await settleCancellation(request.resume.interruptId);
      }
      configureInflightOperationRegistry(
        inflight,
        createOperationRegistryForAgentSetup(setup),
      );
      setup.input.signal = controller.signal;
      const result = await runAgentTurn({
        request,
        setup,
        graphService: this.graphService,
        isCurrent,
        emitEvent: (event) => {
          if (!isCurrent()) return;
          if (event.type === 'interrupt.requested' && wasSubmitted(event.pendingInterrupt.interruptId)) return;
          this.publishRuntimeEvent(peer, event);
        },
        projectToolEvent: (payload) => projectToolOperationEvent({ run: inflight, payload }),
        acceptDelegationOperations: (operations) => {
          if (!isCurrent()) return;
          overlayInflightDelegationOperations(inflight, operations);
        },
        ...(request.kind === 'user_message'
          ? {
              prepareUserMessage: () => request.artifactReferences?.length
                ? createArtifactChatHumanMessage(request.message, request.artifactReferences, deps.artifactStore, {
                  allowImages: (setup.graphConfig.modelInputModalities ?? ['text']).includes('image'),
                  signal: controller.signal,
                })
                : this.tuiSessions.createUserMessage(deps, request.message, request.attachments ?? []),
            }
          : {}),
      });
      if (result.status === 'interrupted' && result.pendingInterrupt) {
        return await finishWaiting(result.pendingInterrupt, true);
      }
      if (result.status === 'interrupted' || inflight.stopRequested) {
        return await settleCancellation();
      }
      if (result.status === 'waiting') {
        if (wasSubmitted(result.pendingInterrupt.interruptId)) {
          return await reportFailure(
            new Error('The submitted review could not continue. Start a new session to continue working.'),
            isCurrent(),
            projectPendingInterrupt(result.pendingInterrupt),
          );
        }
        return await finishWaiting(result.pendingInterrupt);
      }
      this.inflightRequests.finish(peer, inflight, 'completed');
      this.inflightRequests.clear(peer, inflight);
      await refreshSummary();

      console.log(`[chat-host] message.completed sent requestId=${requestId} reply="${result.reply.slice(0, 100)}"`);
      return { outcome: 'completed', reply: result.reply, pendingInterrupt: null };
    } catch (err) {
      if (runStarted && (!turnSetup || err instanceof InitialStateReadError)) {
        // No graph input was submitted. Leave the original form actionable.
        if (request.kind === 'resume' && wasSubmitted(request.resume.interruptId)) this.acceptedReviews.delete(sessionId);
        return await reportFailure(err instanceof InitialStateReadError ? err.cause : err, !invocation.isSuperseded());
      }
      const aborted = controller.signal.aborted
        || (err instanceof Error && err.name === 'AbortError');
      if (aborted) {
        console.warn(`[chat-host] chat interrupted requestId=${requestId}`);
        return await settleCancellation();
      }
      let pendingInterrupt: PendingInterruptProjection | null | undefined;
      if (request.kind === 'resume' && turnSetup) {
        // A failure and a pending review can coexist. An unreadable state is
        // unknown, not an empty checkpoint; preserve the original failure.
        try {
          const pending = await this.graphService.settleAbortedRun(turnSetup);
          pendingInterrupt = pending ? projectPendingInterrupt(pending) : null;
        } catch (readError) {
          console.warn('[chat-host] failed to confirm review state after resume failure:', readError);
        }
        // A stop during this read cannot undo the failure. Only a replacement
        // owning the same thread suppresses this request's terminal event.
        return await reportFailure(err, !invocation.isSuperseded(), pendingInterrupt);
      }
      return await reportFailure(err, isCurrent());
    } finally {
      invocation.settle();
    }
  }
}
