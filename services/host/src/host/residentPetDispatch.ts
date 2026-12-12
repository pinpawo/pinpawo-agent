import type { PendingInterruptProjection } from '@pinpawo/agent-session';
import { reviewDispatchBlocksInput } from './reviewDispatch';
import { parseDeliverables } from '@pinpawo/agent-contracts';
import { randomUUID } from 'node:crypto';
import { copyPetInvocationScope, withPetInvocationContext } from './petInvocationContext';
import { snapshotInvocationContext, withInvocationContext } from './invocationSystemContext';
import { AsyncLocalStorageProviderSingleton } from '@langchain/core/singletons';

import type { AgentChannelSetup } from '../agent/agentChannel';
import { projectPendingInterrupt } from '../conversation/pendingInterruptProjection';
import { PetSessionNotFoundError, PetSessionReviewRefusedError, PetDispatchRefusedError, readPetDispatchMessage, type PetDispatchQueueEntry, type PetDispatchRequest, type ResidentPet } from './contracts';
import {
  readResidentPetRuntimeContext,
  type ResidentPetRuntime,
} from './runtimeContext';

/**
 * One resident authority for one-way inputs, scoped controls and review answers.
 *
 * A dispatch is another entry into the conversation's own turn pipeline. It
 * keeps only what is its own: admission into the Pet's queue, the session it
 * targets, its invocation context, and the lifecycle it reports to observers.
 * Running, cancelling and failing a turn are the pipeline's, so a dispatch
 * handles each exactly as a chat request does.
 */
export function createResidentPet(runtime: ResidentPetRuntime): ResidentPet {
  const context = readResidentPetRuntimeContext(runtime);
  const {
    coordinator,
    runtimeDeps,
    graphService,
    runAgentTurn,
    resolveInvocationContext,
    loadContext,
    sessions,
    localHandlers,
    hostPeer,
    openSessionPeer,
    dispatchLifecycleListeners,
    publishDispatchLifecycle,
  } = context;

  type Supersede = ResidentPet['dispatch']['supersede'];

  async function submit(
    { request, attachments, dispatchId: suppliedDispatchId, scope: suppliedScope, origin: suppliedOrigin, session: suppliedSession, delivery, signal }: PetDispatchRequest,
    replacement?: Parameters<Supersede>[1],
  ): ReturnType<Supersede> {
    let wait;
    while ((wait = coordinator.dispatchWriteBarrier(signal))) await wait;
    const artifactReferences = attachments === undefined ? [] : parseDeliverables(attachments);
    if (replacement && (delivery !== undefined || !suppliedSession?.id || !suppliedScope)) {
      throw new Error('Supersede requires an explicit session and scope, without a delivery mode.');
    }
    if (delivery !== undefined && delivery !== 'interrupt' && delivery !== 'idle-only') throw new Error('Unsupported dispatch delivery.');
    if (delivery && (!suppliedSession?.id || !suppliedScope)) {
      throw new Error(delivery === 'interrupt'
        ? 'Interrupt delivery requires an explicit session and scope.'
        : 'Idle-only delivery requires an explicit session and scope.');
    }
    const dispatchId = suppliedDispatchId?.trim() || randomUUID();
    coordinator.assertDispatchIdAvailable(dispatchId);
    const scope = suppliedScope ? copyPetInvocationScope(suppliedScope) : undefined;
    const origin = suppliedOrigin ? copyPetInvocationScope(suppliedOrigin) : undefined;
    if (origin && (!scope || origin.namespace !== scope.namespace)) throw new Error('Dispatch origin requires a matching scope namespace.');
    const session = suppliedSession ? { ...suppliedSession } : undefined;
    const petId = runtime.petId;
    const resolved = scope && resolveInvocationContext
      ? await resolveInvocationContext(Object.freeze({ petId, ...(session ? { sessionId: session.id } : {}), scope: Object.freeze({ ...scope }), request }))
      : undefined;
    signal?.throwIfAborted();
    if (context.isClosing()) throw new Error('Resident Pet is closing.');
    while ((wait = coordinator.dispatchWriteBarrier(signal))) await wait;
    coordinator.assertDispatchIdAvailable(dispatchId);
    const invocationContext = snapshotInvocationContext(resolved);
    // Replacement only targets an existing binding. Legacy dispatch can
    // register a reserved Session before it admits ordinary work.
    const target = session
      ? replacement
        ? sessions.getSession(petId, session.id)
        : sessions.ensureDispatchSession(petId, session.id, session.create === true)
      : undefined;
    if (replacement && !target) throw new PetDispatchRefusedError('The target Session does not exist.');
    const publishLifecycle: typeof publishDispatchLifecycle = (event) => publishDispatchLifecycle({
      ...event, ...(origin ? { origin: copyPetInvocationScope(origin) } : {}), ...(scope ? { scope: copyPetInvocationScope(scope) } : {}),
      ...(target ? { sessionId: target.id } : {}),
    });
    const readTargetSetup = async () => sessions.buildSessionSetup(runtimeDeps.get(), await loadContext(petId), target!.id);
    const attribution = {
      dispatchId, request, ...(scope ? { scope } : {}),
      ...(origin?.namespace === 'channel' ? { sourceMessageId: origin.id } : {}),
      ...invocationContext,
    };
    let binding: { sessionId: string; runId: string } | undefined;
    const bind = (threadId: string | undefined, runId: string) => {
      const session = target ?? sessions.findSessionByThread(petId, threadId);
      if (!session || session.threadId !== threadId || !runId) throw new Error('Dispatch has no matching Session run.');
      sessions.setPendingDispatch(session.id, { ...attribution, runId });
      binding = { sessionId: session.id, runId };
    };
    const suspend = (threadId: string | undefined, pending: PendingInterruptProjection) => {
      const session = target ?? sessions.findSessionByThread(petId, threadId);
      if (!session) throw new Error('A waiting dispatch has no session to resume from.');
      // A crash before this optional refinement still leaves the exact native
      // run bound. An adapter without a native binding must supply a precise pause.
      try {
        sessions.setPendingDispatch(session.id, {
          ...attribution, ...(binding ? { runId: binding.runId } : {}), interruptId: pending.interruptId,
        });
      } catch (error) {
        // A failed refinement must not suppress the Channel's review reminder
        // when the durable binding already identifies this exact run.
        const saved = sessions.getSession(petId, session.id)?.pendingDispatch;
        if (!binding || binding.sessionId !== session.id || saved?.runId !== binding.runId
          || saved.dispatchId !== dispatchId || saved.interruptId !== undefined) throw error;
        console.warn('[resident-pet] Review pause could not be saved; retaining the original run binding.');
      }
    };

    let executingRequestId: string | undefined;
    let stopRequested = false;
    let executionEnded = false;
    const stop = () => {
      if (executionEnded) return false;
      if (stopRequested) return true;
      // Before the Host owns a request, prevent the selected entry from starting.
      stopRequested = true;
      if (executingRequestId && !localHandlers.interruptRun(executingRequestId)) stopRequested = false;
      return stopRequested;
    };
    let confirmFailedStop: (() => Promise<void>) | undefined;
    const confirmStop = async () => { await confirmFailedStop?.(); };
    const run = () => AsyncLocalStorageProviderSingleton.runWithConfig(
      { callbacks: [] },
      async () => {
        // A Plugin can submit the next Pet while still inside the current Pet's
        // LangChain tool/event callback. This admitted dispatch is a new
        // one-way Agent root, not a child model run, so it must not inherit the
        // caller's callbacks/run id.
        const requestId = `host-${randomUUID()}`;
        if (stopRequested) {
          executionEnded = true;
          publishLifecycle({ dispatchId, request, state: 'interrupted' });
          return;
        }
        // The run belongs to its target; a legacy dispatch runs in the active session.
        const opened = target ? openSessionPeer(target.id) : null;
        const execution: { setup?: AgentChannelSetup } = {};
        const reportFailure = (failure: unknown) => publishLifecycle({
          dispatchId,
          request,
          requestId,
          state: 'failed',
          error: failure instanceof Error ? failure.message : 'internal error',
        });
        publishLifecycle({ dispatchId, request, requestId, state: 'running' });
        try {
          if (stopRequested) {
            executionEnded = true;
            publishLifecycle({ dispatchId, request, requestId, state: 'interrupted' });
            return;
          }
          executingRequestId = requestId;
          const result = await localHandlers.runHostTurn(opened?.peer ?? hostPeer, {
            requestId,
            message: request,
            ...(artifactReferences.length ? { artifactReferences } : {}),
            runAgentTurn: (turn) => withPetInvocationContext(
              { petId, dispatchId, scope, sessionId: target?.id },
              async () => {
                execution.setup = turn.setup;
                return runAgentTurn({
                  ...turn,
                  setup: {
                    ...withInvocationContext(turn.setup, invocationContext),
                    runOrigin: { kind: 'dispatch', bind: runId => bind(turn.setup.input.threadId, runId) },
                  },
                  emitEvent: (event) => {
                    // Dispatch observers follow the conversation whichever session is on screen.
                    const message = readPetDispatchMessage(event);
                    if (message) publishLifecycle({ dispatchId, request, requestId, state: 'message', message });
                    turn.emitEvent(event);
                  },
                });
              },
            ),
          }, target?.id);
          executionEnded = true;
          const { outcome, error, pendingInterrupt, reply } = result;
          if (binding && pendingInterrupt === null) sessions.setPendingDispatch(binding.sessionId, null);
          if (outcome === 'completed') {
            publishLifecycle({ dispatchId, request, requestId, state: 'completed', reply });
            return;
          }
          if (outcome === 'waiting') {
            // The Session's result already names the review that holds this turn.
            suspend(execution.setup?.input.threadId, pendingInterrupt);
            publishLifecycle({ dispatchId, request, requestId, state: 'waiting', pendingInterrupt });
            return;
          }
          if (outcome === 'interrupted') {
            publishLifecycle({ dispatchId, request, requestId, state: 'interrupted' });
            return;
          }
          if (stopRequested && result.settlementFailed && execution.setup) {
            // Retry an unconfirmed graph read, not an already-settled turn
            // whose Dispatch metadata could not be saved.
            const setup = execution.setup;
            confirmFailedStop = async () => {
              const pending = await graphService.settleAbortedRun(setup);
              confirmFailedStop = undefined;
              if (pending) {
                try {
                  const pendingInterrupt = projectPendingInterrupt(pending);
                  suspend(setup.input.threadId, pendingInterrupt);
                  publishLifecycle({ dispatchId, request, requestId, state: 'waiting', pendingInterrupt });
                } catch (failure) {
                  reportFailure(failure);
                }
              } else {
                reportFailure(error);
              }
            };
          }
          throw error ?? new Error('internal error');
        } catch (failure) {
          executionEnded = true;
          if (!confirmFailedStop) reportFailure(failure);
          throw failure;
        } finally {
          opened?.release();
        }
      },
      true,
    );
    const observation = {
      dispatchId, enqueuedAt: new Date().toISOString(),
      ...(origin ? { origin } : {}),
      ...(target ? { sessionId: target.id } : {}),
      ...(scope ? { scope: copyPetInvocationScope(scope) } : {}),
    };
    const onAdmitted = () => publishLifecycle({ dispatchId, request, state: 'queued' });
    const isTargetReady = async () => !reviewDispatchBlocksInput(sessions.getSession(petId, target!.id)?.reviewDispatchReceipt)
      && !(await graphService.readThreadState(await readTargetSetup())).pendingInterrupt;
    const onSuperseded = () => publishLifecycle({ dispatchId, request, state: 'superseded' });
    if (delivery === 'idle-only') {
      const admitted = await coordinator.submitDispatchIfIdle(run, {
        signal, observation, onAdmitted, stop, confirmStop,
        ready: async () => !!sessions.getSession(petId, target!.id) && await isTargetReady(),
      });
      if (!admitted) throw new PetDispatchRefusedError();
      return { stop: 'not_requested' };
    }
    const ready = target ? async () => {
      // A vanished target is not held by a review. Admit it so the run fails
      // through its own failed lifecycle instead of parking forever.
      // Read failures propagate: the Coordinator keeps this work queued.
      return !sessions.getSession(petId, target.id) || await isTargetReady();
    } : undefined;
    if (replacement) {
      const matches = (item: PetDispatchQueueEntry) => item.sessionId === target!.id &&
        item.scope?.namespace === scope!.namespace && item.scope.id === scope!.id;
      coordinator.supersedeDispatch({
        run, ready, observation, stop, confirmStop, onSuperseded,
      }, replacement.pendingDispatchIds, matches);
      onAdmitted();
      if (replacement.stopDispatchId === undefined) return { stop: 'not_requested' };
      return { stop: coordinator.stopDispatch(replacement.stopDispatchId, matches) ? 'requested' : 'not_active' };
    }
    coordinator.submitDispatch(run, ready, observation, { stop, confirmStop, onSuperseded });
    onAdmitted();
    if (delivery === 'interrupt') context.interruptDispatchForInput({ sessionId: target!.id, scope: scope! });
    return { stop: 'not_requested' };
  }

  const dispatch: ResidentPet['dispatch'] = {
    getQueueSnapshot: () => coordinator.getQueueSnapshot(),
    readExecution: target => coordinator.readExecution(target),
    onQueueChange: listener => coordinator.onQueueChange(listener),
    onDispatchLifecycle: listener => {
      dispatchLifecycleListeners.add(listener);
      return () => dispatchLifecycleListeners.delete(listener);
    },
    dispatch: async request => { await submit(request); },
    review: async (sessionId, request) => {
      if (context.isClosing()) throw new Error('Resident Pet dispatch is closed.');
      if (!context.sessions.getSession(runtime.petId, sessionId)) {
        throw new PetSessionNotFoundError(sessionId);
      }
      const { completion } = await context.coordinator.submitReviewAnswer(async (admit) => {
        const { peer, release } = context.openSessionPeer(sessionId);
        try {
          await context.localHandlers.resumeSessionInterrupt(peer, sessionId, {
            type: 'interrupt.resume',
            requestId: request.requestId,
            interruptId: request.interruptId,
            value: { decisions: request.value.decisions },
          }, (error) => {
            if (error) {
              throw new PetSessionReviewRefusedError(
                'review_closed',
                error,
              );
            }
            admit();
          });
        } finally {
          release();
        }
      });
      // Admission may now return 202; the outcome belongs on the stream.
      void completion.catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error('[resident-pet] session review failed:', message);
        context.publishSessionEvent(sessionId, { type: 'error', requestId: request.requestId, message });
      });
    },
    stop: dispatchId => coordinator.stopDispatch(dispatchId),
    supersede: (request, options) => submit(request, { ...options, pendingDispatchIds: [...options.pendingDispatchIds] }),
  };

  return { dispatch, close: context.close };
}
