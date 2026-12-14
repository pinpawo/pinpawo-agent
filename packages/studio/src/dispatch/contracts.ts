import type { PetInvocationScope } from './petInvocationContext';
import type { Deliverable } from '@pinpawo/agent-contracts';
import type { PetSessionReviewRequest } from 'pinpawo/host-runtime';
import type {
  PendingInterruptProjection,
  AgentRuntimeEvent,
  AgentMessageCompletedEvent,
} from '@pinpawo/agent-session';

export type PetDispatchState = 'open' | 'busy' | 'waiting' | 'blocked';
export type PetDispatchSettledState = Exclude<PetDispatchState, 'busy'>;

/** One coherent snapshot of the resident admission queue and its current state. */
export type PetDispatchQueueSnapshot = {
  state: PetDispatchState;
  activeOperation: 'conversation' | 'dispatch' | null;
  queuedConversations: number;
  queuedDispatches: number;
  /** Runtime-owned entries in their current queue order; never includes input text. */
  entries?: PetDispatchQueueEntry[];
  activeDispatch?: PetDispatchQueueEntry;
};

export type PetDispatchQueueEntry = {
  /** Source identity for read-only scheduling observation; not execution context. */
  origin?: PetInvocationScope;
  dispatchId: string;
  enqueuedAt: string;
  sessionId?: string;
  scope?: PetInvocationScope;
};

/** A continuation is only eligible for this exact, explicitly addressed domain session. */
export type PetDispatchTarget = { sessionId: string; scope: PetInvocationScope };

/** Scoped execution facts; not an admission check or a durable history. */
export type PetDispatchExecution = {
  active?: PetDispatchQueueEntry & Pick<PetDispatchLifecycleEvent, 'resumesDispatchId' | 'sourceMessageId' | 'requestId'>;
  queued: PetDispatchQueueEntry[];
  recent: Array<Pick<PetDispatchLifecycleEvent, 'dispatchId' | 'origin' | 'resumesDispatchId' | 'sourceMessageId'> & {
    state: Exclude<PetDispatchLifecycleState, 'queued' | 'running' | 'message'>;
  }>;
};

export type PetWorkDispatch = {
  kind: 'work';
  /** Source identity for observing this submission. */
  origin?: PetInvocationScope;
  /** In-process only. The caller may identify the origin as a message for later review attribution. */
  sourceMessageId?: string;
  request: string;
  /** In-process cancellation until the resident accepts the request. */
  signal?: AbortSignal;
  /** Explicit in-process input references; never inferred from request text. */
  attachments?: readonly Deliverable[];
  /** One ID per admitted dispatch. Never reuse it for another submission. */
  dispatchId?: string;
  /** Explicit durable session; create only when registering a reserved identity. */
  session?: { id: string; create?: boolean };
  /** Explicit Host-admitted domain scope, independent of the Agent Session. */
  scope?: PetInvocationScope;
  /** Accepted priority replaces this Pet's pending Studio inputs and leaves running work alone. */
  delivery?: 'priority' | 'interrupt' | 'idle-only';
};

export function validateWorkDelivery(
  delivery: PetWorkDispatch['delivery'], session?: PetWorkDispatch['session'], scope?: PetInvocationScope,
) {
  if (delivery === undefined) return;
  if (delivery !== 'priority' && delivery !== 'interrupt' && delivery !== 'idle-only') throw new Error('Unsupported dispatch delivery.');
  if (!session?.id || !scope) throw new Error(`${delivery} delivery requires an explicit session and scope.`);
}

/** Resume an interrupt belonging to an earlier Studio dispatch, never ordinary queued work. */
export type PetReviewDispatch = {
  kind: 'review';
  sessionId: string;
  answer: PetSessionReviewRequest;
  dispatchId?: string;
  /** An in-process assertion about the saved continuation, never its source of truth. */
  expectedContinuation?: { dispatchId: string; scope: PetInvocationScope; sourceMessageId: string };
};

/**
 * In-process Studio control. The target is captured before deciding to stop,
 * never supplied by the model or by the Studio HTTP wire.
 */
export type PetStopDispatch = {
  kind: 'stop';
  target: PetDispatchTarget & { dispatchId: string };
  signal?: AbortSignal;
};

export type PetDispatchCommand = PetWorkDispatch | PetReviewDispatch | PetStopDispatch;

export type PetDispatchLifecycleState =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'completed'
  | 'interrupted'
  | 'superseded'
  | 'failed'
  /** Non-terminal: the running dispatch's conversation completed its public reply. */
  | 'message';

/**
 * The dispatch's public reply, as Agent Session carries it. Tool-call messages
 * and their settlements are the run's process and stay in Agent Session.
 */
export type PetDispatchMessage = Omit<AgentMessageCompletedEvent, 'requestId'>;

/** Narrow a runtime event to what dispatch observers see of the conversation. */
export function readPetDispatchMessage(event: AgentRuntimeEvent): PetDispatchMessage | null {
  if (event.type !== 'message.completed') return null;
  const { requestId: _requestId, ...message } = event;
  return message;
}

/**
 * Observation-only lifecycle for one admitted dispatch. This is not an Agent
 * execution handle: callers cannot cancel, resume, or read model output here.
 */
export type PetDispatchLifecycleEvent = {
  /** Independent answer to the interrupt left by this earlier dispatch. */
  resumesDispatchId?: string;
  /** Opaque ID of the original message carried across review answers. */
  sourceMessageId?: string;
  /** Public source identity for read-only correlation, not execution context. */
  origin?: PetInvocationScope;
  dispatchId: string;
  request: string;
  state: PetDispatchLifecycleState;
  requestId?: string;
  error?: string;
  sessionId?: string;
  reply?: string;
  /** Present only on `message`, which never changes the dispatch's state. */
  message?: PetDispatchMessage;
  scope?: PetInvocationScope;
  pendingInterrupt?: PendingInterruptProjection;
};

type ScopedDispatchRequest = Omit<PetWorkDispatch, 'kind' | 'delivery' | 'session' | 'scope'> &
  Required<Pick<PetWorkDispatch, 'scope'>> & { session: { id: string } };

export interface ResidentPetDispatchService {
  getQueueSnapshot(): PetDispatchQueueSnapshot;
  readExecution(target: PetDispatchTarget): PetDispatchExecution;
  onQueueChange(listener: (snapshot: PetDispatchQueueSnapshot) => void): () => void;
  onDispatchLifecycle(listener: (event: PetDispatchLifecycleEvent) => void): () => void;
  /** Admit queued work or resume the exact interrupt owned by a prior dispatch. */
  dispatch(command: PetDispatchCommand): Promise<void>;
  /** Request cancellation of a coordinator-started execution. A true receipt is not settlement. */
  stop(dispatchId: string): boolean;
  /** Admit at the tail and supersede exactly the named pending items in the same scope and Session. */
  supersede(
    request: ScopedDispatchRequest,
    options: { pendingDispatchIds: readonly string[]; stopDispatchId?: string },
  ): Promise<{ stop: 'not_requested' | 'requested' | 'not_active' }>;
}

/** The capabilities exposed to callers that only observe and submit, such as Studio. */
export type PetDispatchPort = Pick<ResidentPetDispatchService,
  'getQueueSnapshot' | 'onQueueChange' | 'onDispatchLifecycle' | 'dispatch' | 'readExecution'>;

export interface ResidentPet {
  readonly dispatch: ResidentPetDispatchService;
  close(): Promise<void>;
}

/** A dispatch was rejected before admission. */
export class PetDispatchRefusedError extends Error {
  constructor(message = 'The resident dispatch slot or target session is not ready.') {
    super(message);
    this.name = 'PetDispatchRefusedError';
  }
}
