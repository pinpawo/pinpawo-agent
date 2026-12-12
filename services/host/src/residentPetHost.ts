import { ResidentReviewStore } from './host/reviewDispatch';
import { withInvocationContext } from './host/invocationSystemContext';
import { readPetDispatchMessage } from './host/contracts';
import { readPetInvocationContext, withPetInvocationContext, withoutPetInvocationContext } from './host/petInvocationContext';
import type { PetDispatchTarget } from './host/contracts';
import { withPetExecutionIdentity } from './host/petCredentials';
import { attributeReviewDispatch } from './host/dispatchContinuation';
import { ActiveRunRegister } from './agent/activeRunRegister';
import { HostGraphService } from './agent/agentGraphService';
import { runAgentSessionTurn } from './agent/chatSessionAdapter';
import {
  buildAgentEventEnvelope,
  type AgentRuntimeEvent,
  type AgentServerMessage,
} from '@pinpawo/agent-session';
import { createChatHostHandlers } from './serverHandlers';
import type { AgentSessionPeerHandlers } from './wire/messageDispatcher';
import {
  ServerTuiSessionService,
  type TuiSessionCheckpointer,
} from './session/serverTuiSessions';
import {
  createChatHostDepsStore,
  type ServerDeps,
} from './serverTypes';
import type { LocalModelProfileRegistry } from './config/llmConfig';
/**
 * The Host runtime: it builds one Pet's runtime and derives the two surfaces
 * that serve it.
 *
 * The port contracts live in host/contracts, and the admission gate shared by
 * conversation and dispatch lives in host/residentPetCoordinator. Both are
 * re-exported here: this module is the Host's entry point, and callers should
 * not have to know which file inside host/ declares what.
 */
export {
  PetDispatchRefusedError,
  PetSessionNotFoundError,
  PetSessionReviewRefusedError,
  ResidentPetInteractionBusyError,
  ResidentPetOperationCancelledError,
  type AgentSessionPeer,
  type PetDispatchLifecycleEvent,
  type PetDispatchLifecycleState,
  type PetDispatchMessage,
  type PetDispatchExecution,
  type PetDispatchPort,
  type ResidentPetDispatchService,
  type PetDispatchQueueSnapshot,
  type PetDispatchQueueEntry,
  type PetDispatchRequest,
  type PetDispatchSettledState,
  type PetDispatchState,
  type PetSessionPort,
  type PetSessionSnapshot,
  type ReviewDispatchReceipt,
  type PetSessionReviewRequest,
  type ResidentPet,
  type ResidentPetCoordinatorOptions,
  type ResidentPetHost,
  type ResidentPetInteraction,
} from './host/contracts';
export { ResidentPetCoordinator } from './host/residentPetCoordinator';

import {
  type AgentSessionPeer,
  type MaybePromise,
  type PetDispatchLifecycleEvent,
  type PetDispatchSettledState,
  type ResidentPetHost,
} from './host/contracts';
import { ResidentPetCoordinator } from './host/residentPetCoordinator';

function defaultLogError(message: string, error: unknown): void {
  console.error(message, error instanceof Error ? error.message : error);
}

export {
  type CreateResidentPetHostOptions,
  type CreateResidentPetRuntimeOptions,
  type ResidentPetRuntime,
} from './host/runtimeContext';
export { createResidentPet } from './host/residentPetDispatch';
export { createResidentPetInteraction } from './host/residentPetInteraction';
export { createResidentPetSessions } from './host/residentPetSessions';

import {
  readResidentPetRuntimeContext,
  registerResidentPetRuntimeContext,
  type CreateResidentPetHostOptions,
  type CreateResidentPetRuntimeOptions,
  type ResidentPetRuntime,
  type ResidentPetRuntimeContext,
} from './host/runtimeContext';
import { createResidentPet } from './host/residentPetDispatch';
import { createResidentPetInteraction } from './host/residentPetInteraction';
import { createResidentPetSessions } from './host/residentPetSessions';

function withDefaultModelProfile(
  registry: LocalModelProfileRegistry,
  modelProfileId: string | undefined,
): LocalModelProfileRegistry {
  if (!modelProfileId || modelProfileId === registry.defaultProfileId) return registry;
  registry.resolve(modelProfileId);
  return Object.freeze({ ...registry, defaultProfileId: modelProfileId });
}

function admitConversationHandlers(
  handlers: AgentSessionPeerHandlers,
  coordinator: ResidentPetCoordinator,
): AgentSessionPeerHandlers {
  // Conversation no longer enters the dispatch queue; it holds the gate for
  // its duration so a dispatch cannot start mid-conversation. Its own
  // admission and ordering live in the local layer (SessionAdmission,
  // ServerSessionCommandQueue, ThreadInvocationCoordinator).
  const admit = <TMessage>(
    handler: (peer: AgentSessionPeer, message: TMessage) => MaybePromise<void>,
  ) => (peer: AgentSessionPeer, message: TMessage) => coordinator.holdForConversation(
    () => Promise.resolve(handler(peer, message)),
  );
  return {
    // A conversation turn holds the gate like any other conversation work.
    // It claims the run register one layer down, in the local admission that
    // starts the run — the gate hold also covers the queue wait before it,
    // which is not yet a run.
    onChatRequest: admit(handlers.onChatRequest),
    onInterruptResume: async (peer, message) => {
      try {
        const { completion } = await coordinator.submitReviewAnswer(
          async (admit) => { admit(); await handlers.onInterruptResume(peer, message); },
        );
        await completion;
      } catch (error) {
        peer.send(buildAgentEventEnvelope({
          type: 'error', requestId: message.requestId,
          message: error instanceof Error ? error.message : 'Review answer failed.',
        }));
      }
    },
    // These controls must reach the active conversation instead of waiting
    // behind it in the same queue.
    onRunInterrupt: handlers.onRunInterrupt,
    onNewSession: admit(handlers.onNewSession),
    onRuntimeConfigUpdate: admit(handlers.onRuntimeConfigUpdate),
    // Snapshot is observational and already serialized per peer by the local
    // handler. It must remain reachable while a resident operation is active.
    onSessionSnapshotGet: handlers.onSessionSnapshotGet,
    onSessionList: handlers.onSessionList,
    ...(handlers.onSessionCompact ? { onSessionCompact: admit(handlers.onSessionCompact) } : {}),
    onSessionNew: admit(handlers.onSessionNew),
    onSessionResume: admit(handlers.onSessionResume),
    onModelList: handlers.onModelList,
    onModelSelect: admit(handlers.onModelSelect),
    onClose: handlers.onClose,
    ...(handlers.log ? { log: handlers.log } : {}),
    ...(handlers.logError ? { logError: handlers.logError } : {}),
    ...(handlers.logWarn ? { logWarn: handlers.logWarn } : {}),
  };
}

/** Build the Pet-scoped graph/session/Coordinator without constructing a transport. */
export async function createResidentPetRuntime(
  options: CreateResidentPetRuntimeOptions,
): Promise<ResidentPetRuntime> {
  const modelProfiles = withDefaultModelProfile(options.modelProfiles, options.modelProfileId);
  const deps: ServerDeps & {
    chatCheckpointer: TuiSessionCheckpointer;
  } = {
    petId: options.petId,
    petName: options.petName,
    modelProfiles,
    runtimeConfig: options.runtimeConfig,
    toolAuthorizationMode: options.toolAuthorizationMode,
    autoAuthorizationSafetyLevel: options.autoAuthorizationSafetyLevel,
    chatCheckpointer: options.checkpointer,
    toolkitInventory: options.toolkitInventory,
    artifactStore: options.artifactStore,
    capabilityCatalog: {
      getSnapshot: () => ({ capabilities: options.capabilities }),
    },
    ...(options.defaultCapabilityName
      ? { defaultCapabilityName: options.defaultCapabilityName }
      : {}),
    ...(options.petDocument ? { petDocument: options.petDocument } : {}),
  };
  const runtimeDeps = createChatHostDepsStore(deps);
  const graphService = options.graphService ?? new HostGraphService();
  const loadContext = options.loadContext
    ?? (async () => ({
      pet: { id: options.petId, name: options.petName },
      traceUserId: options.traceUserId,
    }));
  const reviews = new ResidentReviewStore(options.sessionStatePath);
  const sessions = new ServerTuiSessionService({
    state: reviews.state,
    saveState: reviews.save,
    graphService,
    loadContext,
    runtimeConfig: deps.runtimeConfig,
    checkpointer: options.checkpointer,
    defaultModelProfileId: deps.modelProfiles.defaultProfileId,
  });

  if (!sessions.hasActiveSession(deps.petId) && options.adoptThreadId) {
    const legacy = await options.checkpointer.getTuple({
      configurable: { thread_id: options.adoptThreadId },
    });
    if (legacy) sessions.adoptInitialThread(deps.petId, options.adoptThreadId);
  }
  sessions.getActiveSession(deps.petId);

  const isReady = async (sessionId: string) => {
    const session = sessions.getSession(deps.petId, sessionId);
    return !!session && !reviews.blocksInput(sessionId)
      && !(await sessions.readSessionPendingInterrupt(runtimeDeps.get(), session));
  };
  const readSettledState = async (): Promise<PetDispatchSettledState> => {
    const active = sessions.peekActiveSessionId(deps.petId);
    return active && await isReady(active) ? 'open' : 'waiting';
  };
  const activeRuns = new ActiveRunRegister();
  const coordinator = new ResidentPetCoordinator({ readSettledState, hasActiveRun: () => activeRuns.read() !== null });
  const interactivePeer: { current: AgentSessionPeer | null } = { current: null };
  const dispatchLifecycleListeners = new Set<(event: PetDispatchLifecycleEvent) => void>();
  const messageListeners = new Set<(message: AgentServerMessage) => void>();
  const sessionListeners = new Map<string, Set<(message: AgentServerMessage) => void>>();
  const sessionPeers = new WeakMap<AgentSessionPeer, string>();
  const openSessionPeers = new Set<AgentSessionPeer>();
  const notify = (
    listeners: Iterable<(message: AgentServerMessage) => void>,
    message: AgentServerMessage,
  ) => {
    for (const listener of listeners) {
      try { listener(message); } catch (error) {
        defaultLogError('[resident-pet] event observer failed:', error);
      }
    }
  };
  const publishMessage = (message: AgentServerMessage) => {
    notify(messageListeners, message);
    const peer = interactivePeer.current;
    if (!peer || !peer.isConnected()) return;
    try {
      peer.send(message);
    } catch (error) {
      defaultLogError('[resident-pet] failed to publish Agent Session event:', error);
    }
  };
  const publishSessionMessage = (sessionId: string, message: AgentServerMessage) => {
    const observers = sessionListeners.get(sessionId);
    if (observers) notify([...observers], message);
    // The Pet-level stream and the interactive client follow the active session.
    if (sessions.peekActiveSessionId(deps.petId) === sessionId) publishMessage(message);
  };
  const publishSessionEvent = (sessionId: string, event: AgentRuntimeEvent) => {
    publishSessionMessage(sessionId, buildAgentEventEnvelope(event));
  };
  const publishRuntimeEvent = (event: AgentRuntimeEvent) => {
    const activeId = sessions.peekActiveSessionId(deps.petId);
    if (activeId) publishSessionEvent(activeId, event);
    else publishMessage(buildAgentEventEnvelope(event));
  };
  const observeSession = (sessionId: string, listener: (message: AgentServerMessage) => void) => {
    let observers = sessionListeners.get(sessionId);
    if (!observers) sessionListeners.set(sessionId, observers = new Set());
    const entry = (message: AgentServerMessage) => listener(message);
    observers.add(entry);
    return () => {
      observers.delete(entry);
      if (!observers.size && sessionListeners.get(sessionId) === observers) sessionListeners.delete(sessionId);
    };
  };
  const openSessionPeer = (sessionId: string) => {
    const peer: AgentSessionPeer = {
      isConnected: () => closing === null,
      send: (message) => { publishSessionMessage(sessionId, message); return closing === null; },
    };
    sessionPeers.set(peer, sessionId);
    openSessionPeers.add(peer);
    return { peer, release: () => { openSessionPeers.delete(peer); } };
  };
  const hostPeer: AgentSessionPeer = {
    isConnected: () => closing === null,
    send: (message) => { publishMessage(message); return closing === null; },
  };
  const publishDispatchLifecycle = (event: PetDispatchLifecycleEvent) => {
    coordinator.observeDispatchLifecycle(event);
    for (const listener of dispatchLifecycleListeners) {
      try {
        listener(event);
      } catch (error) {
        defaultLogError('[resident-pet] dispatch lifecycle listener failed:', error);
      }
    }
  };
  const executeTurn = options.runAgentTurn ?? runAgentSessionTurn;
  let scopedTurn: { target: PetDispatchTarget; interrupt: () => void } | undefined;
  const matchesTarget = (left: { sessionId?: string; scope?: PetDispatchTarget['scope'] }, right: PetDispatchTarget) => (
    left.sessionId === right.sessionId && left.scope?.namespace === right.scope.namespace && left.scope.id === right.scope.id
  );
  const interruptDispatchForInput = (target: PetDispatchTarget) => {
    if (scopedTurn && matchesTarget(scopedTurn.target, target)) {
      scopedTurn.interrupt();
      return;
    }
    // The run register also covers setup before the Agent wrapper starts.
    // Interrupt that concrete request; never save a flag that could later
    // cancel a human-review resume under the same dispatch identity.
    const active = coordinator.getQueueSnapshot().activeDispatch;
    const run = activeRuns.read(target.sessionId);
    if (active && run && matchesTarget(active, target) && coordinator.prioritizePendingDispatch(target)) {
      localHandlers.interruptRun(run.requestId);
    }
  };
  const runAgentTurn: typeof executeTurn = (input) => withPetExecutionIdentity(deps.petId, async () => {
    // An injected runner can have effects immediately; only our adapter can
    // attest that *its* initial read failed before invoking the graph.
    if (executeTurn !== runAgentSessionTurn) input.onResumePreflightFailure = undefined;
    const invocation = readPetInvocationContext();
    if (!invocation?.sessionId || !invocation.scope) return executeTurn(input);
    const target = { sessionId: invocation.sessionId, scope: invocation.scope };
    const interrupt = () => {
      if (!input.setup.input.signal?.aborted && coordinator.prioritizePendingDispatch(target)) {
        localHandlers.interruptRun(input.request.requestId);
      }
    };
    const current = { target, interrupt };
    scopedTurn = current;
    try {
      input.setup.input.signal?.throwIfAborted();
      return await executeTurn({
        ...input,
        setup: { ...input.setup, input: {
          ...input.setup.input,
          onDelegationComplete: async () => {
            await input.setup.input.onDelegationComplete?.();
            input.setup.input.signal?.throwIfAborted();
            // Queue presence is not permission to preempt accepted work. Only
            // explicit delivery=interrupt (or Stop) may interrupt this turn.
          },
        } },
      });
    } finally {
      if (scopedTurn === current) scopedTurn = undefined;
    }
  });
  const dispatchRunner: ResidentPetRuntimeContext['dispatchRunner'] = (attribution, sessionId, onMessage, onBound) =>
    turn => withoutPetInvocationContext(() => withPetInvocationContext(
      { petId: deps.petId, dispatchId: attribution.dispatchId, sessionId, scope: attribution.scope },
      async () => {
        const setup = withInvocationContext(turn.setup, attribution);
        if (onBound) {
          setup.beforeRun = runId => {
            const session = sessions.findSessionByThread(deps.petId, setup.input.threadId);
            if (!session || (sessionId && session.id !== sessionId)) throw new Error('No matching Session for this run.');
            reviews.bind(session, runId, attribution);
            onBound(session.id, runId);
          };
        }
        return runAgentTurn({ ...turn, setup, emitEvent: event => {
          const message = readPetDispatchMessage(event);
          if (message) onMessage(message);
          turn.emitEvent(event);
        } });
      },
    ));
  const runReviewTurn = attributeReviewDispatch({
    reviews, coordinator, dispatchRunner, isInteractive: peer => !sessionPeers.has(peer), publishLifecycle: publishDispatchLifecycle,
  });
  const localHandlers: ReturnType<typeof createChatHostHandlers> = createChatHostHandlers(runtimeDeps, {
    persistToolAuthorizationMode: options.persistToolAuthorizationMode,
    chatGraphService: graphService,
    tuiSessions: sessions,
    loadContext,
    runAgentTurn: (input) => withoutPetInvocationContext(() => {
      if (input.request.kind === 'user_message') {
        input.setup.beforeRun = runId => {
          const session = sessions.findSessionByThread(deps.petId, input.setup.input.threadId);
          if (!session) throw new Error('The interactive run has no Session.');
          reviews.bind(session, runId);
        };
      }
      return runAgentTurn(input);
    }),
    runReviewTurn,
    inputBlocked: reviews.blocksInput,
    // A session-bound origin publishes to its session; any other origin is a
    // turn of the active session.
    publishRuntimeEvent: (origin, event) => {
      const sessionId = sessionPeers.get(origin);
      if (sessionId) publishSessionEvent(sessionId, event);
      else publishRuntimeEvent(event);
    },
    activeRuns,
    // A dispatch or a Host-owned request runs on a peer other than the one
    // asking to stop it.
    interruptHostRun: (requestId) => localHandlers.interruptRun(requestId),
  });
  const peerHandlers = admitConversationHandlers(localHandlers.peerHandlers, coordinator);
  let closing: Promise<void> | null = null;

  const runtime = Object.freeze({
    petId: deps.petId,
  }) as ResidentPetRuntime;

  const close = () => {
    closing ??= (async () => {
      // Fence both scheduling layers before any await or abort callback.
      localHandlers.close();
      const quiescent = coordinator.close();
      const peer = interactivePeer.current;
      interactivePeer.current = null;
      if (peer) await peerHandlers.onClose(peer);
      await peerHandlers.onClose(hostPeer);
      for (const sessionPeer of openSessionPeers) await peerHandlers.onClose(sessionPeer);
      openSessionPeers.clear();
      await quiescent;
      messageListeners.clear();
      sessionListeners.clear();
    })();
    return closing;
  };

  const context: ResidentPetRuntimeContext = {
    runtime,
    runtimeDeps,
    reviews,
    isReady,
    dispatchRunner,
    ...(options.resolveInvocationContext ? { resolveInvocationContext: options.resolveInvocationContext } : {}),
    sessions,
    coordinator,
    localHandlers,
    peerHandlers,
    interactivePeer,
    hostPeer,
    messageListeners,
    publishRuntimeEvent,
    publishSessionMessage,
    publishSessionEvent,
    observeSession,
    openSessionPeer,
    dispatchLifecycleListeners,
    publishDispatchLifecycle,
    activeRuns,
    interruptDispatchForInput,
    close,
    isClosing: () => closing !== null,
  };
  registerResidentPetRuntimeContext(runtime, context);
  await coordinator.refreshState();
  return runtime;
}

/** Derive the one-way dispatch surface from an existing resident runtime. */
/** Compose the two independently constructible surfaces for a Host owner. */
export async function createResidentPetHost(
  options: CreateResidentPetHostOptions,
): Promise<ResidentPetHost> {
  const runtime = await createResidentPetRuntime(options);
  const resident = createResidentPet(runtime);
  const interaction = createResidentPetInteraction(runtime);
  const sessions = createResidentPetSessions(runtime);
  const { close } = readResidentPetRuntimeContext(runtime);
  return {
    resident,
    interaction,
    sessions,
    close,
  };
}
