import type {
  AgentClientMessage,
  AgentRuntimeEvent,
  AgentServerMessage,
  AgentSessionSnapshot,
  AgentTimelineEntry,
  HumanReviewResponse,
  PendingInterruptProjection,
} from '@pinpawo/agent-session';
import type { InvocationInputContext } from './invocationSystemContext';

export type HostTurnOutcome =
  | { outcome: 'completed'; reply: string; pendingInterrupt: null; error?: never }
  | { outcome: 'waiting'; pendingInterrupt: PendingInterruptProjection; reply?: never; error?: never }
  | { outcome: 'interrupted'; pendingInterrupt?: PendingInterruptProjection | null; reply?: never; error?: never }
  | { outcome: 'failed' | 'fatal_failed'; error: unknown; pendingInterrupt?: PendingInterruptProjection | null; settlementFailed?: true; reply?: never };

/** Persistence is opaque to Host; the observer owns the payload. */
export type PersistTurnContinuation = (value: Record<string, unknown> | null) => void;
export type ReviewTarget = {
  sessionId: string;
  requestId: string;
  interruptId: string;
  continuation?: Record<string, unknown>;
  persist: PersistTurnContinuation;
};

export type TurnObserver = {
  input: InvocationInputContext;
  within<T>(run: () => Promise<T>): Promise<T>;
  event(event: AgentRuntimeEvent): void;
  settled(result: HostTurnOutcome): void;
  failed(error: unknown): void;
};

export type ResidentHooks = {
  isolate?<T>(run: () => Promise<T>): Promise<T>;
  review?(target: ReviewTarget): TurnObserver | undefined;
};

/** An exact-session caller can require ownership at admission. No observer means refusal. */
export type ReviewAdmissionOptions = {
  requireObserver: NonNullable<ResidentHooks['review']>;
};

export type GateState = 'open' | 'busy' | 'waiting' | 'blocked';
export type GateSnapshot = {
  state: GateState;
  activeOperation: 'conversation' | 'work' | null;
  queuedConversations: number;
  queuedWork: number;
  entries?: object[];
  activeWork?: object;
};

export interface AgentSessionPeer {
  isConnected(): boolean;
  send(message: AgentServerMessage): boolean;
}

export interface ResidentPetInteraction {
  snapshot(): Promise<AgentServerMessage>;
  getQueueSnapshot(): Pick<GateSnapshot, 'state'>;
  subscribe(listener: (message: AgentServerMessage) => void): () => void;
  request(message: AgentClientMessage): Promise<void>;
  connect(peer: AgentSessionPeer): Promise<void> | void;
  handle(peer: AgentSessionPeer, message: AgentClientMessage): Promise<void>;
  disconnect(peer: AgentSessionPeer): Promise<void> | void;
  close(): Promise<void>;
}

/** A human-review answer addressed to one session's current interrupt. */
export type PetSessionReviewRequest = {
  requestId: string;
  interruptId: string;
  value: { decisions: HumanReviewResponse[] };
};

/**
 * Exact-session observation, plus the one write it allows: answering that
 * session's current review.
 *
 * Nothing here selects, creates, or resumes a session, and observing claims
 * no interactive connection. A session is addressed by id and never falls
 * back to the active one.
 */
/** How much of a session's timeline a read carries. */
export type PetSessionReadOptions = {
  /** Only the newest entries; omitted, the whole timeline. */
  timelineLimit?: number;
};

export type PetSessionHistoryQuery = { before: string; limit: number };
export type PetSessionHistoryPage = { entries: AgentTimelineEntry[]; omitted: number };

export interface PetSessionPort {
  /** A bounded chronological slice strictly before an exact timeline entry. */
  history?(sessionId: string, query: PetSessionHistoryQuery): Promise<PetSessionHistoryPage>;
  /** The session's authoritative snapshot. */
  snapshot(sessionId: string, options?: PetSessionReadOptions): Promise<AgentSessionSnapshot>;
  /**
   * Follow one session. The first message is a `session.snapshot.result`;
   * every later one is a message of that session only, in order. Messages
   * published while the snapshot is read are delivered after it, not lost.
   */
  observe(
    sessionId: string,
    listener: (message: AgentServerMessage) => void,
    options?: PetSessionReadOptions,
  ): Promise<() => void>;
  /**
   * Hand a review answer to the Host. Resolves once the Host owns it, not
   * when the review takes effect: the outcome (a resumed run, or an error)
   * arrives on the session's observation under the same requestId. An answer
   * the Host can already tell it will not run (the review is no longer
   * current, or the Pet is running another turn) is refused here instead,
   * with a `PetSessionReviewRefusedError`.
   */
  review(sessionId: string, request: PetSessionReviewRequest, options?: ReviewAdmissionOptions): Promise<void>;
}

export interface ResidentPetHost {
  readonly interaction: ResidentPetInteraction;
  readonly sessions: PetSessionPort;
  close(): Promise<void>;
}

export type MaybePromise<T> = T | Promise<T>;

export type ResidentPetCoordinatorOptions = {
  initialState?: Exclude<GateState, 'busy'>;
  /** Read the authoritative active-thread checkpoint after an operation settles. */
  readSettledState: () => MaybePromise<GateState>;
  hasActiveRun?: () => boolean;
  logError?: (message: string, error: unknown) => void;
};

export type QueuedOperation = {
  kind: 'conversation' | 'work';
  ready?: () => Promise<boolean>;
  run: () => Promise<void>;
  token?: object;
  stop?: () => boolean;
  confirmStop?: () => Promise<void>;
  onSuperseded?: () => void;
};

/** A second interactive client tried to attach to a Host that already has one. */
export class ResidentPetInteractionBusyError extends Error {
  readonly code = 'interaction_busy';

  constructor(
    message = 'This Pet already has an interactive client.',
  ) {
    super(message);
    this.name = 'ResidentPetInteractionBusyError';
  }
}

/** The addressed session does not exist or belongs to another Pet. */
export class PetSessionNotFoundError extends Error {
  readonly code = 'session_not_found';

  constructor(sessionId: string) {
    super(`Session "${sessionId}" does not exist for this Pet.`);
    this.name = 'PetSessionNotFoundError';
  }
}

/**
 * A review answer refused before the Host took it: `review_closed` when the
 * answered review is not the session's current one, `session_busy` when the
 * Pet is running a turn or already resuming another answer.
 */
export class PetSessionReviewRefusedError extends Error {
  constructor(readonly code: 'review_closed' | 'session_busy', message: string) {
    super(message);
    this.name = 'PetSessionReviewRefusedError';
  }
}

export class ResidentPetOperationCancelledError extends Error {
  constructor(message = 'Resident Pet operation was cancelled before it started.') {
    super(message);
    this.name = 'ResidentPetOperationCancelledError';
  }
}
