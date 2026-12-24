import type {
  AgentClientMessage,
  AgentServerMessage,
  AgentSessionSnapshot,
  AgentSessionSummary,
} from '@pinpawo/agent-session';
import { hostMessageText, tuiText } from '../i18n/text';

type TimerHandle = ReturnType<typeof setTimeout>;

export type ResumeSessionResult = {
  session: AgentSessionSummary;
  snapshot: AgentSessionSnapshot;
  replacedIncompatible?: true;
};

export type StartNewSessionResult = ResumeSessionResult;

export type CompactSessionResult = {
  compacted: boolean;
  snapshot: AgentSessionSnapshot;
};

type PendingSessionCommand =
  | {
      operation: 'list';
      requestId: string;
      timer: TimerHandle | null;
      resolve: (sessions: AgentSessionSummary[]) => void;
      reject: (error: Error) => void;
    }
  | {
      operation: 'new';
      replacing: boolean;
      requestId: string;
      timer: TimerHandle | null;
      resolve: (result: StartNewSessionResult) => void;
      reject: (error: Error) => void;
    }
  | {
      operation: 'resume';
      requestId: string;
      sessionId: string;
      timer: TimerHandle | null;
      resolve: (result: ResumeSessionResult) => void;
      reject: (error: Error) => void;
    }
  | {
      operation: 'compact';
      requestId: string;
      sessionId: string;
      timer: TimerHandle | null;
      resolve: (result: CompactSessionResult) => void;
      reject: (error: Error) => void;
    };

type SessionCommandServerMessage = Extract<
  AgentServerMessage,
  {
    type:
      | 'session.list.result'
      | 'session.new.result'
      | 'session.resume.result'
      | 'session.compact.result'
      | 'session.error';
  }
>;

export type SessionCommandCoordinatorOptions = {
  requestIdFactory: () => string;
  send: (message: AgentClientMessage) => boolean;
  getUnavailableReason: () => string | null;
  getSessionId: () => string;
  onSnapshot: (snapshot: AgentSessionSnapshot, replacedIncompatible?: boolean) => void;
  /** Newest timeline entries a resumed session's snapshot carries. */
  timelineLimit: number;
  timeoutMs: number;
  compactTimeoutMs: number;
  setTimer: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimer: (timer: TimerHandle) => void;
};

export class SessionCommandCoordinator {
  private readonly commands = new Map<string, PendingSessionCommand>();

  constructor(private readonly options: SessionCommandCoordinatorOptions) {}

  hasPending() {
    return this.commands.size > 0;
  }

  startNewSession(
    reason: 'new' | 'attach-incompatible' | 'resume-incompatible' = 'new',
  ): Promise<StartNewSessionResult> {
    // During attach the old snapshot could not be loaded, so the controller
    // cannot become ready until the Host accepts this normal session.new.
    const replacing = reason !== 'new';
    const failure = (error: Error) => replacing
      ? new Error(tuiText().incompatibleSessionFailed(error.message), { cause: error })
      : error;
    const unavailable = this.unavailableReason(reason === 'attach-incompatible');
    if (unavailable) return Promise.reject(failure(new Error(unavailable)));

    const requestId = this.options.requestIdFactory();
    return new Promise((resolve, reject) => {
      const pending: PendingSessionCommand = {
        operation: 'new',
        replacing,
        requestId,
        timer: null,
        resolve,
        reject: (error) => reject(failure(error)),
      };
      this.start(pending, { type: 'session.new', requestId });
    });
  }

  listSessions(): Promise<AgentSessionSummary[]> {
    const unavailable = this.unavailableReason();
    if (unavailable) return Promise.reject(new Error(unavailable));

    const requestId = this.options.requestIdFactory();
    return new Promise((resolve, reject) => {
      const pending: PendingSessionCommand = {
        operation: 'list',
        requestId,
        timer: null,
        resolve,
        reject,
      };
      this.start(pending, { type: 'session.list', requestId });
    });
  }

  resumeSession(sessionId: string): Promise<ResumeSessionResult> {
    const normalizedSessionId = sessionId.trim();
    if (!normalizedSessionId) {
      return Promise.reject(new Error('session id is required'));
    }
    const unavailable = this.unavailableReason();
    if (unavailable) return Promise.reject(new Error(unavailable));

    const requestId = this.options.requestIdFactory();
    return new Promise((resolve, reject) => {
      const pending: PendingSessionCommand = {
        operation: 'resume',
        requestId,
        sessionId: normalizedSessionId,
        timer: null,
        resolve,
        reject,
      };
      this.start(pending, {
        type: 'session.resume',
        requestId,
        sessionId: normalizedSessionId,
        timelineLimit: this.options.timelineLimit,
      });
    });
  }

  compactSession(): Promise<CompactSessionResult> {
    const unavailable = this.unavailableReason();
    if (unavailable) return Promise.reject(new Error(unavailable));

    const sessionId = this.options.getSessionId().trim();
    if (!sessionId) {
      return Promise.reject(new Error('session id is required'));
    }
    const requestId = this.options.requestIdFactory();
    return new Promise((resolve, reject) => {
      const pending: PendingSessionCommand = {
        operation: 'compact',
        requestId,
        sessionId,
        timer: null,
        resolve,
        reject,
      };
      this.start(
        pending,
        { type: 'session.compact', requestId, sessionId },
        this.options.compactTimeoutMs,
      );
    });
  }

  handleMessage(message: SessionCommandServerMessage) {
    if (message.type === 'session.list.result') {
      const pending = this.commands.get(message.requestId);
      if (pending?.operation !== 'list') return;
      this.clear(pending);
      pending.resolve(message.sessions);
      return;
    }

    if (message.type === 'session.new.result') {
      const pending = this.commands.get(message.requestId);
      if (pending?.operation !== 'new') return;
      this.clear(pending);
      this.options.onSnapshot(message.snapshot, pending.replacing);
      pending.resolve({
        session: message.session,
        snapshot: message.snapshot,
        ...(pending.replacing && { replacedIncompatible: true }),
      });
      return;
    }

    if (message.type === 'session.resume.result') {
      const pending = this.commands.get(message.requestId);
      if (pending?.operation !== 'resume') return;
      if (
        pending.sessionId !== message.session.id
        || pending.sessionId !== message.snapshot.session.sessionId
      ) {
        this.clear(pending);
        pending.reject(new Error(
          'session resume response did not match the requested session',
        ));
        return;
      }
      this.clear(pending);
      this.options.onSnapshot(message.snapshot);
      pending.resolve({
        session: message.session,
        snapshot: message.snapshot,
      });
      return;
    }

    if (message.type === 'session.compact.result') {
      const pending = this.commands.get(message.requestId);
      if (pending?.operation !== 'compact') return;
      if (message.snapshot.session.sessionId !== pending.sessionId) {
        this.clear(pending);
        pending.reject(new Error(
          'session compact response did not match the requested session',
        ));
        return;
      }
      this.clear(pending);
      this.options.onSnapshot(message.snapshot);
      pending.resolve({
        compacted: message.compacted,
        snapshot: message.snapshot,
      });
      return;
    }

    const pending = this.commands.get(message.requestId);
    if (!pending || pending.operation !== message.operation) return;
    this.clear(pending);
    if (pending.operation === 'resume' && message.code === 'session_incompatible') {
      this.startNewSession('resume-incompatible').then(pending.resolve, pending.reject);
      return;
    }
    pending.reject(new Error(hostMessageText(message)));
  }

  cancelAll(message: string) {
    for (const command of [...this.commands.values()]) {
      this.clear(command);
      command.reject(new Error(message));
    }
  }

  private unavailableReason(attaching = false) {
    const unavailable = attaching ? null : this.options.getUnavailableReason();
    if (unavailable) return unavailable;
    if (this.commands.size > 0) {
      return 'another session command is already in progress';
    }
    return null;
  }

  private start(
    command: PendingSessionCommand,
    message: AgentClientMessage,
    timeoutMs = this.options.timeoutMs,
  ) {
    this.commands.set(command.requestId, command);
    command.timer = this.options.setTimer(() => {
      if (this.commands.get(command.requestId) !== command) return;
      this.commands.delete(command.requestId);
      command.timer = null;
      command.reject(new Error(
        `session ${command.operation} request timed out`,
      ));
    }, timeoutMs);
    if (!this.options.send(message)) {
      this.clear(command);
      command.reject(new Error(
        `session ${command.operation} request could not be sent`,
      ));
    }
  }

  private clear(command: PendingSessionCommand) {
    if (command.timer) {
      this.options.clearTimer(command.timer);
      command.timer = null;
    }
    this.commands.delete(command.requestId);
  }
}
