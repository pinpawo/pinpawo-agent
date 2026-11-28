import {
  applySessionSnapshot,
  reduceSession,
  type AgentLocalAttachment,
  type ChatRequestMessage,
  type AgentSession,
  type AgentSessionSnapshot,
  readHumanReviewPendingInterrupt,
  type ReviewResponse,
  type ToolAuthorizationSafetyLevel,
  type ToolAuthorizationMode,
} from '@pinpawo/agent-session';
import { formatAttachmentDisplayText } from '../attachments/attachmentModel';
import { prepareReviewDecision } from './reviewDecision';
import {
  RuntimeConfigCoordinator,
  type UpdateToolAuthorizationModeResult,
} from './runtimeConfigCoordinator';
import {
  SessionCommandCoordinator,
  type CompactSessionResult,
  type ResumeSessionResult,
  type StartNewSessionResult,
} from './sessionCommandCoordinator';
import {
  reconcileSessionSnapshot,
} from './sessionSnapshot';
import {
  SessionTransportCoordinator,
  type SessionApplicationServerMessage,
} from './sessionTransportCoordinator';
import {
  ModelProfileCoordinator,
  type ListModelProfilesResult,
} from './modelProfileCoordinator';
import type {
  CancelReviewResult,
  InterruptResolvedReviewResult,
  InterruptRunResult,
  SubmitChatResult,
  SubmitReviewResponseResult,
  TuiConnectionStatus,
  TuiSessionControllerOptions,
  TuiSessionState,
} from './sessionControllerTypes';

export type {
  CompactSessionResult,
  ResumeSessionResult,
  StartNewSessionResult,
} from './sessionCommandCoordinator';
export type {
  UpdateToolAuthorizationModeResult,
} from './runtimeConfigCoordinator';
export {
  ModelProfileCommandError,
} from './modelProfileCoordinator';
export type {
  ListModelProfilesResult,
} from './modelProfileCoordinator';
export type {
  CancelReviewResult,
  InterruptResolvedReviewResult,
  InterruptRunResult,
  SubmitChatResult,
  SubmitReviewResponseResult,
  TuiConnectionStatus,
  TuiSessionControllerOptions,
  TuiSessionState,
} from './sessionControllerTypes';

const DEFAULT_RECONNECT_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000] as const;
const DEFAULT_SNAPSHOT_TIMEOUT_MS = 5_000;
const DEFAULT_TIMELINE_LIMIT = 100;
const DEFAULT_SESSION_COMMAND_TIMEOUT_MS = 5_000;
const DEFAULT_SESSION_COMPACT_TIMEOUT_MS = 120_000;

export class TuiSessionController {
  private readonly now: () => number;
  private readonly requestIdFactory: () => string;
  private readonly transport: SessionTransportCoordinator;
  private readonly listeners = new Set<(state: TuiSessionState) => void>();
  private readonly sessionCommands: SessionCommandCoordinator;
  private readonly modelProfiles: ModelProfileCoordinator;
  private readonly runtimeConfig: RuntimeConfigCoordinator;
  private reviewSubmission?: { requestId: string; sessionId: string; interruptId: string };
  private readonly failedReviews = new Map<string, { interruptId: string; message: string }>();
  private state: TuiSessionState = {
    connection: 'idle',
    session: createPendingSession(),
  };

  constructor(options: TuiSessionControllerOptions) {
    this.now = options.now ?? Date.now;
    this.requestIdFactory = options.requestIdFactory ?? (() => crypto.randomUUID());
    const sessionCommandTimeoutMs = options.sessionCommandTimeoutMs
      ?? DEFAULT_SESSION_COMMAND_TIMEOUT_MS;
    const setTimer = options.setTimer ?? setTimeout;
    const clearTimer = options.clearTimer ?? clearTimeout;
    const timelineLimit = options.timelineLimit ?? DEFAULT_TIMELINE_LIMIT;
    this.transport = new SessionTransportCoordinator({
      connectionFactory: options.connectionFactory,
      requestIdFactory: this.requestIdFactory,
      reconnectDelaysMs: options.reconnectDelaysMs?.length
        ? options.reconnectDelaysMs
        : DEFAULT_RECONNECT_DELAYS_MS,
      // `null` is an explicit "no timeout", so it must survive `??`.
      snapshotTimeoutMs: options.snapshotTimeoutMs === undefined
        ? DEFAULT_SNAPSHOT_TIMEOUT_MS
        : options.snapshotTimeoutMs,
      timelineLimit,
      setTimer,
      clearTimer,
      onConnection: (connection, detail) => {
        this.setConnection(connection, detail);
      },
      onSnapshot: (snapshot, reason) => {
        const liveSession = this.state.session;
        if (
          (reason === 'completion' || reason === 'manual')
          && !isAnchoredWindow(liveSession, snapshot.session)
        ) {
          // Reconciling a window against live entries needs a shared entry to
          // line them up; without one (a single run longer than the window,
          // whose live ids are not yet the checkpoint's), read it all.
          this.transport.requestCompletionSnapshot({ whole: true });
          return;
        }
        const session = reconcileSessionSnapshot(
          liveSession,
          snapshot,
          reason,
          this.now(),
        );
        if (reason === 'manual' && !liveSession.activeRun && !session.activeRun) {
          options.onManualSnapshotApplied?.(reason);
        }
        if (reason === 'startup' || reason === 'reconnect') {
          this.state = {
            connection: 'ready',
            session,
          };
          this.notify();
        } else {
          this.updateSession(session);
        }
      },
      onMessage: (message) => this.handleMessage(message),
      onDisconnected: () => {
        this.sessionCommands.cancelAll('host disconnected');
        this.modelProfiles.cancelAll('host disconnected');
        this.runtimeConfig.cancel('host disconnected');
      },
    });
    this.sessionCommands = new SessionCommandCoordinator({
      requestIdFactory: this.requestIdFactory,
      send: (message) => this.transport.send(message),
      getUnavailableReason: () => this.sessionCommandUnavailable(),
      getSessionId: () => this.state.session.sessionId,
      onSnapshot: (snapshot) => {
        this.transport.clearSnapshotRequests();
        this.updateSession(applySessionSnapshot(
          this.state.session,
          snapshot,
          { observedAt: this.now() },
        ));
      },
      timeoutMs: sessionCommandTimeoutMs,
      timelineLimit,
      compactTimeoutMs: options.sessionCompactTimeoutMs
        ?? DEFAULT_SESSION_COMPACT_TIMEOUT_MS,
      setTimer,
      clearTimer,
    });
    this.modelProfiles = new ModelProfileCoordinator({
      requestIdFactory: this.requestIdFactory,
      send: (message) => this.transport.send(message),
      getUnavailableReason: () => this.modelCommandUnavailable(),
      getSessionId: () => this.state.session.sessionId,
      onSelected: (snapshot) => {
        this.updateSession(applySessionSnapshot(
          this.state.session,
          snapshot,
          {
            observedAt: this.now(),
            preserveOmittedTokenUsage: true,
            preserveOmittedSessionTokenUsage: true,
          },
        ));
      },
      timeoutMs: sessionCommandTimeoutMs,
      setTimer,
      clearTimer,
    });
    this.runtimeConfig = new RuntimeConfigCoordinator({
      requestIdFactory: this.requestIdFactory,
      send: (message) => this.transport.send(message),
      getUnavailableReason: () => this.runtimeConfigUpdateUnavailable(),
      onUpdated: (toolAuthorizationMode, autoAuthorizationSafetyLevel) => {
        this.updateSession({
          ...this.state.session,
          runtime: {
            ...this.state.session.runtime,
            toolAuthorizationMode,
            autoAuthorizationSafetyLevel,
          },
        });
      },
      timeoutMs: sessionCommandTimeoutMs,
      setTimer,
      clearTimer,
    });
  }

  getState() {
    return this.state;
  }

  subscribe(listener: (state: TuiSessionState) => void) {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start() {
    this.transport.start();
  }

  stop() {
    this.sessionCommands.cancelAll('session command cancelled');
    this.modelProfiles.cancelAll('model command cancelled');
    this.runtimeConfig.cancel('runtime config update cancelled');
    this.transport.stop();
  }

  submitChat(
    message: string,
    attachments: readonly AgentLocalAttachment[] = [],
  ): SubmitChatResult {
    return this.submitChatWithTransition(message, attachments);
  }

  refreshSession(): { ok: true } | { ok: false; reason: 'not-ready' } {
    if (this.state.connection !== 'ready' || !this.transport.isConnected()) {
      return { ok: false, reason: 'not-ready' };
    }
    this.transport.requestManualSnapshot();
    return { ok: true };
  }

  /**
   * The session with its whole timeline, for a reader such as the transcript
   * pager. The live session holds only a window of a long one; the earlier
   * entries are read once and not kept. Falls back to the live session, whose
   * `timelineWindow` still says what is missing.
   */
  async readTranscriptSession(): Promise<AgentSession> {
    const live = this.state.session;
    if (!live.timelineWindow) return live;
    const whole = await this.transport.readWholeSnapshot();
    return whole ? withEarlierTimeline(live, whole.session) : live;
  }

  private submitChatWithTransition(
    message: string,
    attachments: readonly AgentLocalAttachment[],
  ): SubmitChatResult {
    if (!message.trim() && attachments.length === 0) {
      return { ok: false, reason: 'empty' };
    }
    if (this.state.connection !== 'ready' || !this.transport.isConnected()) {
      return { ok: false, reason: 'not-ready' };
    }
    if (
      this.state.session.activeRun
      || readHumanReviewPendingInterrupt(this.state.session.pendingInterrupt)
      || this.sessionCommands.hasPending()
      || this.modelProfiles.hasPending()
      || this.runtimeConfig.hasPending()
    ) {
      return { ok: false, reason: 'busy' };
    }

    const requestId = this.requestIdFactory();
    if (!this.transport.send({
      type: 'chat_request',
      requestId,
      message,
      ...(attachments.length ? { attachments: [...attachments] } : {}),
    })) {
      return { ok: false, reason: 'send-failed' };
    }
    this.transport.invalidateCompletionSnapshotState();
    this.updateSession(reduceSession(this.state.session, {
      type: 'user.accepted',
      requestId,
      kind: 'chat',
      text: formatAttachmentDisplayText(message, attachments),
    }, { observedAt: this.now() }));
    return { ok: true, requestId };
  }

  interruptRun(): InterruptRunResult {
    if (this.state.connection !== 'ready' || !this.transport.isConnected()) {
      return { ok: false, reason: 'not-ready' };
    }
    const run = this.state.session.activeRun;
    if (!run) {
      return readHumanReviewPendingInterrupt(this.state.session.pendingInterrupt)
        ? { ok: false, reason: 'review-active' }
        : { ok: false, reason: 'idle' };
    }
    if (run.state === 'interrupting') {
      return { ok: false, reason: 'already-interrupting' };
    }
    if (!this.transport.send({
      type: 'run.interrupt',
      requestId: run.requestId,
    })) {
      return { ok: false, reason: 'send-failed' };
    }
    this.updateSession(reduceSession(
      this.state.session,
      {
        type: 'run.interrupting',
        requestId: run.requestId,
      },
      { observedAt: this.now() },
    ));
    return { ok: true, requestId: run.requestId };
  }

  interruptResolvedReview(params: {
    interruptId: string;
  }): InterruptResolvedReviewResult {
    if (this.state.connection !== 'ready' || !this.transport.isConnected()) {
      return { ok: false, reason: 'not-ready' };
    }
    const run = this.state.session.activeRun;
    const pendingInterrupt = readHumanReviewPendingInterrupt(
      this.state.session.pendingInterrupt,
    );
    if (!pendingInterrupt) {
      return { ok: false, reason: 'closed' };
    }
    if (
      !run
      || pendingInterrupt.interruptId !== params.interruptId
    ) {
      return { ok: false, reason: 'stale' };
    }
    if (!this.transport.send({
      type: 'run.interrupt',
      requestId: run.requestId,
    })) {
      return { ok: false, reason: 'send-failed' };
    }
    this.updateSession(reduceSession(this.state.session, {
      type: 'run.interrupting',
      requestId: run.requestId,
    }, { observedAt: this.now() }));
    return { ok: true, requestId: run.requestId };
  }

  startNewSession(): Promise<StartNewSessionResult> {
    return this.sessionCommands.startNewSession();
  }

  listSessions() {
    return this.sessionCommands.listSessions();
  }

  resumeSession(sessionId: string): Promise<ResumeSessionResult> {
    return this.sessionCommands.resumeSession(sessionId);
  }

  compactSession(): Promise<CompactSessionResult> {
    const request = this.sessionCommands.compactSession();
    if (!this.sessionCommands.hasPending()) {
      return request;
    }

    this.state = {
      ...this.state,
      pendingSessionCommand: 'compact',
    };
    this.notify();
    return request.finally(() => {
      if (this.state.pendingSessionCommand !== 'compact') return;
      this.state = {
        ...this.state,
        pendingSessionCommand: undefined,
      };
      this.notify();
    });
  }

  updateToolAuthorizationMode(
    toolAuthorizationMode: ToolAuthorizationMode,
    autoAuthorizationSafetyLevel: ToolAuthorizationSafetyLevel,
  ): Promise<UpdateToolAuthorizationModeResult> {
    return this.runtimeConfig.updateToolAuthorizationMode(
      toolAuthorizationMode,
      autoAuthorizationSafetyLevel,
    );
  }

  listModelProfiles(): Promise<ListModelProfilesResult> {
    return this.modelProfiles.list();
  }

  selectModelProfile(
    modelProfileId: string,
    expectedSessionId: string,
  ): Promise<AgentSessionSnapshot> {
    return this.modelProfiles.select(modelProfileId, expectedSessionId);
  }

  cancelModelProfileList() {
    this.modelProfiles.cancelLists();
  }

  getReviewFailure() {
    const { sessionId, pendingInterrupt } = this.state.session;
    const failure = this.failedReviews.get(sessionId);
    return failure && failure.interruptId === pendingInterrupt?.interruptId ? failure.message : null;
  }

  getActionableReview() {
    return this.getReviewFailure() ? null : readHumanReviewPendingInterrupt(this.state.session.pendingInterrupt);
  }

  private beginReviewSubmission(requestId: string, interruptId: string) {
    this.reviewSubmission = { requestId, sessionId: this.state.session.sessionId, interruptId };
    this.transport.invalidateCompletionSnapshotState();
    this.updateSession(reduceSession(this.state.session, {
      type: 'interrupt.resume.accepted',
      requestId,
      interruptId,
    }, { observedAt: this.now() }));
  }

  submitReviewResponse(params: {
    interruptId: string;
    responses: readonly ReviewResponse[];
    optionId: string;
    inputText?: string;
  }): SubmitReviewResponseResult {
    if (!this.reviewTransportReady()) {
      return { ok: false, reason: 'not-ready' };
    }
    const pendingInterrupt = this.getActionableReview();
    if (!pendingInterrupt || this.state.session.activeRun) {
      return { ok: false, reason: 'closed' };
    }
    if (pendingInterrupt.interruptId !== params.interruptId) {
      return { ok: false, reason: 'stale' };
    }
    const prepared = prepareReviewDecision({
      pendingInterrupt,
      responses: params.responses,
      optionId: params.optionId,
      inputText: params.inputText,
    });
    if (!prepared.ok) {
      return prepared;
    }
    if (!prepared.shouldSend) {
      return {
        ok: true,
        status: 'advanced',
        decision: prepared.decision,
        responses: prepared.responses,
      };
    }
    const requestId = this.requestIdFactory();
    if (!this.transport.send({
      type: 'interrupt.resume',
      requestId,
      interruptId: pendingInterrupt.interruptId,
      value: { decisions: [...prepared.responses] },
    })) {
      return { ok: false, reason: 'send-failed' };
    }
    this.beginReviewSubmission(requestId, pendingInterrupt.interruptId);
    return {
      ok: true,
      status: 'sent',
      decision: prepared.decision,
      responses: prepared.responses,
    };
  }

  cancelReview(params: {
    interruptId: string;
  }): CancelReviewResult {
    if (!this.reviewTransportReady()) {
      return { ok: false, reason: 'not-ready' };
    }
    const pendingInterrupt = this.getActionableReview();
    if (!pendingInterrupt || this.state.session.activeRun) {
      return { ok: false, reason: 'closed' };
    }
    if (pendingInterrupt.interruptId !== params.interruptId) {
      return { ok: false, reason: 'stale' };
    }
    const requestId = this.requestIdFactory();
    if (!this.transport.send({
      type: 'interrupt.resume',
      requestId,
      interruptId: pendingInterrupt.interruptId,
      value: { action: 'cancel' },
    })) {
      return { ok: false, reason: 'send-failed' };
    }
    this.beginReviewSubmission(requestId, pendingInterrupt.interruptId);
    return { ok: true };
  }

  private handleMessage(message: SessionApplicationServerMessage) {
    if (
      message.type === 'model.list.result'
      || message.type === 'model.select.result'
      || message.type === 'model.select.error'
    ) {
      this.modelProfiles.handleMessage(message);
      return;
    }

    if (
      message.type === 'runtime_config.result'
      || message.type === 'runtime_config.error'
    ) {
      this.runtimeConfig.handleMessage(message);
      return;
    }

    if (
      message.type === 'session.list.result'
      || message.type === 'session.new.result'
      || message.type === 'session.resume.result'
      || message.type === 'session.compact.result'
      || message.type === 'session.error'
    ) {
      this.sessionCommands.handleMessage(message);
      return;
    }

    if (message.type === 'event') {
      const { event } = message;
      const submission = this.reviewSubmission;
      if (submission?.requestId === event.requestId) {
        if (event.type === 'error' && event.code !== 'interrupt_response_invalid'
          && event.code !== 'interrupt_stale' && event.code !== 'interrupt_closed'
          && event.code !== 'interrupt_wrong_session') {
          // A system failure ends this submission. Do not reopen the same
          // card from a refresh; the pending checkpoint remains untouched.
          this.failedReviews.set(submission.sessionId, {
            interruptId: submission.interruptId,
            message: event.message || 'Review stopped before it could finish.',
          });
        }
        if (event.type === 'error' || event.type === 'interrupt.requested'
          || event.type === 'message.completed' || event.type === 'run.interrupted') {
          this.reviewSubmission = undefined;
        }
      }
      if (message.event.type === 'interrupt.requested') {
        // A pending interrupt is newer than every completion refresh requested
        // before this runtime boundary. Those older responses may still update
        // aggregate metadata, but cannot replace live projection state.
        this.transport.invalidateCompletionSnapshotState();
      }
      this.updateSession(reduceSession(this.state.session, {
        type: 'runtime.event',
        event: message.event,
      }, { observedAt: this.now() }));
      if (
        message.event.type === 'message.completed'
        || message.event.type === 'run.interrupted'
        || message.event.type === 'error'
      ) {
        this.transport.requestCompletionSnapshot();
      }
      return;
    }

    if (message.type === 'interrupting') {
      this.updateSession(reduceSession(this.state.session, {
        type: 'run.interrupting',
        requestId: message.requestId,
      }, { observedAt: this.now() }));
      return;
    }

    if (message.type === 'pong') return;
    assertNever(message);
  }

  private sessionCommandUnavailable() {
    if (this.state.connection !== 'ready' || !this.transport.isConnected()) {
      return 'host is not connected';
    }
    if (
      this.state.session.activeRun
      || this.getActionableReview()
    ) {
      return 'wait for the current response to finish';
    }
    if (this.modelProfiles.hasPending()) {
      return 'a model command is already in progress';
    }
    if (this.runtimeConfig.hasPending()) {
      return 'runtime config is being updated';
    }
    return null;
  }

  private runtimeConfigUpdateUnavailable() {
    if (this.state.connection !== 'ready' || !this.transport.isConnected()) {
      return 'host is not connected';
    }
    if (
      this.state.session.activeRun
      || readHumanReviewPendingInterrupt(this.state.session.pendingInterrupt)
    ) {
      return 'wait for the current response to finish';
    }
    if (this.sessionCommands.hasPending()) {
      return 'a session command is in progress';
    }
    if (this.modelProfiles.hasPending()) {
      return 'a model command is in progress';
    }
    return null;
  }

  private reviewTransportReady() {
    return this.state.connection === 'ready' && this.transport.isConnected();
  }

  private modelCommandUnavailable() {
    if (this.state.connection !== 'ready' || !this.transport.isConnected()) {
      return 'host is not connected';
    }
    if (this.state.session.sessionId === 'pending') {
      return 'wait for session synchronization';
    }
    if (
      this.state.session.activeRun
      || readHumanReviewPendingInterrupt(this.state.session.pendingInterrupt)
    ) {
      return 'wait for the current response to finish';
    }
    if (this.sessionCommands.hasPending()) {
      return 'a session command is in progress';
    }
    if (this.modelProfiles.hasPending()) {
      return 'another model command is already in progress';
    }
    if (this.runtimeConfig.hasPending()) {
      return 'runtime config is being updated';
    }
    return null;
  }

  private updateSession(session: AgentSession) {
    if (session === this.state.session) return;
    this.state = { ...this.state, session };
    this.notify();
  }

  private setConnection(
    connection: TuiConnectionStatus,
    connectionDetail?: string,
  ) {
    if (
      this.state.connection === connection
      && this.state.connectionDetail === connectionDetail
    ) {
      return;
    }
    this.state = {
      ...this.state,
      connection,
      ...(connectionDetail ? { connectionDetail } : { connectionDetail: undefined }),
    };
    this.notify();
  }

  private notify() {
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }
}

function createPendingSession(): AgentSession {
  return {
    sessionId: 'pending',
    kind: 'chat',
    timeline: [],
    activeRun: null,
    pendingInterrupt: null,
  };
}

function assertNever(value: never): never {
  throw new Error(`unhandled agent server message: ${String(value)}`);
}

/** Entries `whole` has before the first entry `live` holds, then `live`'s own. */
export function withEarlierTimeline(live: AgentSession, whole: AgentSession): AgentSession {
  if (whole.sessionId !== live.sessionId) return live;
  const first = live.timeline[0];
  const held = first ? whole.timeline.findIndex((entry) => entry.id === first.id) : whole.timeline.length;
  if (held < 0) return live;
  const session = { ...live, timeline: [...whole.timeline.slice(0, held), ...live.timeline] };
  delete session.timelineWindow;
  return session;
}

/** Whether a windowed snapshot starts at an entry the live session holds. */
function isAnchoredWindow(live: AgentSession, incoming: AgentSession) {
  if (!incoming.timelineWindow || live.sessionId !== incoming.sessionId || live.timeline.length === 0) return true;
  const first = incoming.timeline[0];
  return Boolean(first && live.timeline.some((entry) => entry.id === first.id));
}
