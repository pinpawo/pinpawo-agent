import type { DispatchAttribution, ResidentReviewStore } from './reviewDispatch';
import type { InvocationContextResult } from './invocationSystemContext';
import type {
  AgentCapability,
  PetDocument,
} from '@pinpawo/pet-agent';
import type { AgentRuntimeEvent, AgentServerMessage } from '@pinpawo/agent-session';

import type { ActiveRunRegister } from '../agent/activeRunRegister';
import type { HostGraphService } from '../agent/agentGraphService';
import type {
  AgentSessionTurnOptions,
  AgentSessionTurnResult,
} from '../agent/chatSessionAdapter';
import type { loadAgentContext } from '../contextLoader';
import type { createChatHostHandlers, ServerHandlerOptions } from '../serverHandlers';
import type { AgentSessionPeerHandlers } from '../wire/messageDispatcher';
import type { ServerTuiSessionService, TuiSessionCheckpointer } from '../session/serverTuiSessions';
import type { ServerDeps, ServerRuntimeDepsStore } from '../serverTypes';
import type { HostExecutionConfig } from '../config/hostExecutionConfig';
import type { LocalModelProfileRegistry } from '../config/llmConfig';
import type {
  AgentSessionPeer,
  PetDispatchLifecycleEvent,
  PetDispatchTarget,
  PetDispatchMessage,
} from './contracts';
import type { ResidentPetCoordinator } from './residentPetCoordinator';
import type { PetInvocationScope } from './petInvocationContext';

/**
 * What the two surfaces share.
 *
 * `createResidentPet` and `createResidentPetInteraction` are constructed
 * independently but serve one Pet, so neither owns the runtime: they receive
 * an opaque `ResidentPetRuntime` handle and read this context from it. The
 * handle is branded and the map is private, so a surface cannot be built from
 * a runtime this module did not create.
 */

export type CreateResidentPetRuntimeOptions = HostExecutionConfig & {
  /** Host identity used for session ownership and graph isolation. */
  petId: string;
  petName: string;
  /** Optional attribution passed to Host tracing, outside the Agent contract. */
  traceUserId?: string;
  modelProfiles: LocalModelProfileRegistry;
  modelProfileId?: string;
  defaultCapabilityName?: string;
  petDocument?: PetDocument;
  capabilities: readonly AgentCapability[];
  toolkitInventory: ServerDeps['toolkitInventory'];
  artifactStore?: ServerDeps['artifactStore'];
  checkpointer: TuiSessionCheckpointer;
  /** Pet-scoped Agent Session registry path owned by the composing Host. */
  sessionStatePath: string;
  loadContext?: typeof loadAgentContext;
  graphService?: HostGraphService;
  /** Shared Agent Session turn runner used by conversation and headless input. */
  runAgentTurn?: (options: AgentSessionTurnOptions) => Promise<AgentSessionTurnResult>;
  /** Host persistence port for updated startup defaults. */
  persistToolAuthorizationMode?: ServerHandlerOptions['persistToolAuthorizationMode'];
  /** Existing opaque checkpoint thread, adopted only when no Agent Session exists. */
  adoptThreadId?: string;
  /** Resolve common invocation context from a trusted scope at admission. */
  resolveInvocationContext?: (target: Readonly<{
    petId: string;
    sessionId?: string;
    scope: PetInvocationScope;
    /** The admitted request, before any queue wait or model processing. */
    request?: string;
  }>) => Promise<InvocationContextResult>;
};

export type CreateResidentPetHostOptions = CreateResidentPetRuntimeOptions;

declare const residentPetRuntimeBrand: unique symbol;

/** Opaque shared runtime context used to derive either resident surface. */
export interface ResidentPetRuntime {
  readonly petId: string;
  readonly [residentPetRuntimeBrand]: never;
}

export type ResidentPetRuntimeContext = {
  runtime: ResidentPetRuntime;
  runtimeDeps: ServerRuntimeDepsStore;
  reviews: ResidentReviewStore;
  isReady: (sessionId: string) => Promise<boolean>;
  dispatchRunner: (
    attribution: DispatchAttribution, sessionId: string | undefined, onMessage: (message: PetDispatchMessage) => void,
    onBound?: (sessionId: string, runId: string) => void,
  ) => NonNullable<CreateResidentPetRuntimeOptions['runAgentTurn']>;
  resolveInvocationContext?: CreateResidentPetRuntimeOptions['resolveInvocationContext'];
  sessions: ServerTuiSessionService;
  coordinator: ResidentPetCoordinator;
  localHandlers: ReturnType<typeof createChatHostHandlers>;
  peerHandlers: AgentSessionPeerHandlers;
  /** One WebSocket client; passive readers and Host-owned HTTP commands do not claim it. */
  interactivePeer: { current: AgentSessionPeer | null };
  hostPeer: AgentSessionPeer;
  messageListeners: Set<(message: AgentServerMessage) => void>;
  /** Publish one event of the active session. */
  publishRuntimeEvent: (event: AgentRuntimeEvent) => void;
  /**
   * Publish one message of an exact session: to that session's observers,
   * and to the active-session observers only when it is the active session.
   */
  publishSessionMessage: (sessionId: string, message: AgentServerMessage) => void;
  publishSessionEvent: (sessionId: string, event: AgentRuntimeEvent) => void;
  /** Follow one session's messages; returns the detach function. */
  observeSession: (sessionId: string, listener: (message: AgentServerMessage) => void) => () => void;
  /**
   * A Host-owned peer bound to one session. Whatever a turn sends to it, or
   * publishes with it as origin, reaches that session's observers.
   */
  openSessionPeer: (sessionId: string) => { peer: AgentSessionPeer; release: () => void };
  dispatchLifecycleListeners: Set<(event: PetDispatchLifecycleEvent) => void>;
  publishDispatchLifecycle: (event: PetDispatchLifecycleEvent) => void;
  /** Shared with the local handlers: conversation and dispatch claim one register. */
  activeRuns: ActiveRunRegister;
  /** Called only after the new dispatch has been accepted into this runtime's queue. */
  interruptDispatchForInput: (target: PetDispatchTarget) => void;
  close: () => Promise<void>;
  isClosing: () => boolean;
};

const residentPetRuntimeContexts = new WeakMap<object, ResidentPetRuntimeContext>();

export function readResidentPetRuntimeContext(runtime: ResidentPetRuntime): ResidentPetRuntimeContext {
  const context = residentPetRuntimeContexts.get(runtime);
  if (!context) {
    throw new Error('Resident Pet runtime was not created by this host runtime.');
  }
  return context;
}

/** Bind a freshly constructed context to its opaque handle. */
export function registerResidentPetRuntimeContext(
  runtime: ResidentPetRuntime,
  context: ResidentPetRuntimeContext,
): void {
  residentPetRuntimeContexts.set(runtime, context);
}
