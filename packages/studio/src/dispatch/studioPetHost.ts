import { randomUUID } from 'node:crypto';
import { parseDeliverables } from '@pinpawo/agent-contracts';
import {
  createResidentPetRuntime, createResidentPetInteraction, createResidentPetSessions, createResidentWork,
  snapshotInvocationContext, type CreateResidentPetRuntimeOptions, type InvocationContextResult,
  type PetSessionPort, type ResidentPetInteraction, type ResidentPetRuntime, type ReviewTarget, type TurnObserver,
} from 'pinpawo/host-runtime';
import { copyPetInvocationScope, withoutPetInvocationContext, type PetInvocationScope } from './petInvocationContext';
import { attributeReviewDispatch, observeDispatch } from './dispatchContinuation';
import { DispatchQueue, matchesTarget } from './dispatchQueue';
import { DispatchExecutionProjection } from './dispatchExecution';
import { PetDispatchRefusedError, type PetDispatchLifecycleEvent, type PetWorkDispatch, type PetStopDispatch, type ResidentPet } from './contracts';

export type StudioPetOptions = Omit<CreateResidentPetRuntimeOptions, 'hooks'> & {
  resolveInvocationContext?: (target: Readonly<{
    petId: string;
    sessionId?: string;
    scope: PetInvocationScope;
    request?: string;
  }>) => Promise<InvocationContextResult>;
};

export type StudioPetHost = {
  runtime: ResidentPetRuntime;
  resident: ResidentPet;
  sessions: Pick<PetSessionPort, 'history' | 'snapshot' | 'observe'>;
  close: ResidentPet['close'];
  interaction: ResidentPetInteraction & Pick<ResidentPet['dispatch'], 'getQueueSnapshot'>;
};

export async function createStudioPetHost({ resolveInvocationContext, ...options }: StudioPetOptions): Promise<StudioPetHost> {
  const { petId } = options;
  const dispatchExecution = new DispatchExecutionProjection();
  const dispatchLifecycleListeners = new Set<(event: PetDispatchLifecycleEvent) => void>();
  const publishDispatchLifecycle = (event: PetDispatchLifecycleEvent) => {
    if (event.state === 'running' && event.resumesDispatchId) queue.recordId(event.dispatchId);
    dispatchExecution.observe(event, queue.selectedId);
    for (const listener of dispatchLifecycleListeners) {
      try { listener(event); } catch (error) {
        console.error('[studio] dispatch lifecycle listener failed:', error instanceof Error ? error.message : error);
      }
    }
  };
  let activeReview: { sessionId: string; scope: PetInvocationScope; requestId: string } | undefined;
  const observeReview = (target: ReviewTarget, dispatchId?: string) => {
    const observer = attributeReviewDispatch(petId, target, publishDispatchLifecycle, dispatchId);
    if (!observer || !target.continuation?.scope) return observer;
    const scope = copyPetInvocationScope(target.continuation.scope as PetInvocationScope);
    const { sessionId, requestId } = target;
    return {
      ...observer,
      async within(run) {
        activeReview = { sessionId, scope, requestId };
        try { return await observer.within(run); } finally { activeReview = undefined; }
      },
    } satisfies TurnObserver;
  };
  const runtime = await createResidentPetRuntime({ ...options, hooks: { isolate: withoutPetInvocationContext, review: observeReview } });
  const { review: resume, ...sessions } = createResidentPetSessions(runtime);
  const work = createResidentWork(runtime);
  const { coordinator, close } = work;
  const queue = new DispatchQueue(coordinator);
  const reservedReplacements = new Set<string>();
  const assertAvailable = (id: string) => {
    if (reservedReplacements.has(id)) throw new PetDispatchRefusedError('Dispatch ID is reserved for a replacement.');
    queue.assertAvailable(id);
  };
  async function stopExact(target: PetStopDispatch['target'], replacing: boolean, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const snapshot = queue.getQueueSnapshot();
    const execution = dispatchExecution.read(target, snapshot);
    if (execution.active?.dispatchId !== target.dispatchId
      || (replacing && (snapshot.queuedDispatches > 0 || snapshot.queuedConversations > 0))
      || !queue.stop(target.dispatchId, target)) {
      throw new PetDispatchRefusedError('The observed dispatch is no longer stoppable without changing other work.');
    }
    let wait;
    while ((wait = coordinator.workWriteBarrier(signal))) await wait;
    const terminal = dispatchExecution.read(target, queue.getQueueSnapshot()).recent
      .find(event => event.dispatchId === target.dispatchId);
    if (terminal?.state !== 'interrupted') {
      throw new PetDispatchRefusedError('The observed dispatch did not settle as interrupted.');
    }
  }

  type Supersede = ResidentPet['dispatch']['supersede'];

  async function submit(
    { request, attachments, dispatchId: suppliedDispatchId, scope: suppliedScope, origin: suppliedOrigin,
      sourceMessageId, session: suppliedSession, delivery, signal }: Omit<PetWorkDispatch, 'kind'>,
    replacement?: Parameters<Supersede>[1],
    stopBeforeSubmit?: PetStopDispatch['target'],
  ): ReturnType<Supersede> {
    let wait;
    while ((wait = coordinator.workWriteBarrier(signal))) await wait;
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
    assertAvailable(dispatchId);
    const scope = suppliedScope ? copyPetInvocationScope(suppliedScope) : undefined;
    const origin = suppliedOrigin ? copyPetInvocationScope(suppliedOrigin) : undefined;
    if (origin && (!scope || origin.namespace !== scope.namespace)) throw new Error('Dispatch origin requires a matching scope namespace.');
    if (sourceMessageId !== undefined && sourceMessageId !== origin?.id) {
      throw new Error('Dispatch source message ID must match the origin ID.');
    }
    const session = suppliedSession ? { ...suppliedSession } : undefined;
    const resolved = scope && resolveInvocationContext
      ? await resolveInvocationContext(Object.freeze({ petId, ...(session ? { sessionId: session.id } : {}), scope: Object.freeze({ ...scope }), request }))
      : undefined;
    signal?.throwIfAborted();
    while ((wait = coordinator.workWriteBarrier(signal))) await wait;
    assertAvailable(dispatchId);
    const invocationContext = snapshotInvocationContext(resolved);
    // Replacement only targets an existing binding. Legacy dispatch can
    // register a reserved Session before it admits ordinary work.
    if ((replacement || stopBeforeSubmit) && !work.exists(session!.id)) throw new PetDispatchRefusedError('The target Session does not exist.');
    const target = session && !replacement && !stopBeforeSubmit ? { id: work.ensure(session.id, session.create === true) } : session;
    const publishLifecycle: typeof publishDispatchLifecycle = (event) => publishDispatchLifecycle({
      ...event, ...(origin ? { origin: copyPetInvocationScope(origin) } : {}), ...(scope ? { scope: copyPetInvocationScope(scope) } : {}),
      ...(target ? { sessionId: target.id } : {}),
    });
    const { run, stop, confirmStop } = work.prepare({
      sessionId: target?.id, message: request, artifactReferences,
      cancelled: () => publishLifecycle({ dispatchId, request, state: 'interrupted' }),
      start: (requestId, persist) => observeDispatch(petId, {
        dispatchId, requestId, request, sessionId: target?.id, scope,
      }, invocationContext, value => persist(value && sourceMessageId ? { ...value, sourceMessageId } : value), publishLifecycle),
    });
    const observation = {
      dispatchId, enqueuedAt: new Date().toISOString(),
      ...(origin ? { origin } : {}),
      ...(target ? { sessionId: target.id } : {}),
      ...(scope ? { scope: copyPetInvocationScope(scope) } : {}),
    };
    const onAdmitted = () => publishLifecycle({ dispatchId, request, state: 'queued' });
    const isTargetReady = () => work.ready(target!.id);
    const onSuperseded = () => publishLifecycle({ dispatchId, request, state: 'superseded' });
    if (delivery === 'idle-only') {
      const admitted = await queue.submitIfIdle(observation, {
        signal, run, onAdmitted, stop, confirmStop,
        ready: async () => work.exists(target!.id) && await isTargetReady(),
      });
      if (!admitted) throw new PetDispatchRefusedError();
      return { stop: 'not_requested' };
    }
    const ready = target ? async () => {
      // A vanished target is not held by a review. Admit it so the run fails
      // through its own failed lifecycle instead of parking forever.
      // Read failures propagate: the Coordinator keeps this work queued.
      return !work.exists(target.id) || await isTargetReady();
    } : undefined;
    if (stopBeforeSubmit) {
      reservedReplacements.add(dispatchId);
      try {
        await stopExact(stopBeforeSubmit, true, signal);
        while ((wait = coordinator.workWriteBarrier(signal))) await wait;
        if (!work.exists(target!.id)) throw new PetDispatchRefusedError('The target Session no longer exists.');
      } finally {
        reservedReplacements.delete(dispatchId);
      }
      queue.assertAvailable(dispatchId);
    }
    queue.submit(observation, { run, ready, stop, confirmStop, onSuperseded }, replacement?.pendingDispatchIds);
    onAdmitted();
    if (replacement?.stopDispatchId !== undefined) {
      const requested = queue.stop(replacement.stopDispatchId, { sessionId: target!.id, scope: scope! });
      return { stop: requested ? 'requested' : 'not_active' };
    }
    if (delivery === 'interrupt') {
      const address = { sessionId: target!.id, scope: scope! };
      const current = activeReview ?? queue.getQueueSnapshot().activeDispatch;
      if (current && matchesTarget(current, address) && queue.prioritize(address)) {
        work.interrupt(address.sessionId, activeReview?.requestId);
      }
    }
    return { stop: 'not_requested' };
  }

  const dispatch: ResidentPet['dispatch'] = {
    getQueueSnapshot: () => queue.getQueueSnapshot(),
    readExecution: target => dispatchExecution.read(target, queue.getQueueSnapshot()),
    onQueueChange: listener => queue.onQueueChange(listener),
    onDispatchLifecycle: listener => {
      dispatchLifecycleListeners.add(listener);
      return () => dispatchLifecycleListeners.delete(listener);
    },
    async dispatch(command) {
      if (command.kind === 'review') {
        const { sessionId, answer, dispatchId } = command;
        return resume(sessionId, answer, { requireObserver: target => observeReview(target, dispatchId) });
      }
      if (command.kind === 'stop') {
        const { target, signal, replacement } = command;
        const observed = { ...target, scope: copyPetInvocationScope(target.scope) };
        if (replacement) {
          await submit({ ...replacement, scope: observed.scope, session: { id: observed.sessionId }, signal }, undefined, observed);
        } else {
          await stopExact(observed, false, signal);
        }
        return;
      }
      await submit(command);
    },
    stop: dispatchId => queue.stop(dispatchId),
    supersede: (request, options) => submit(request, { ...options, pendingDispatchIds: [...options.pendingDispatchIds] }),
  };

  const interaction = createResidentPetInteraction(runtime);
  return {
    runtime, resident: { dispatch, close }, sessions, close,
    interaction: { ...interaction, getQueueSnapshot: dispatch.getQueueSnapshot },
  };
}
