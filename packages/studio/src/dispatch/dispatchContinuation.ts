import { randomUUID } from 'node:crypto';
import { snapshotInvocationContext, type InvocationInputContext, type ReviewTarget, type TurnObserver } from 'pinpawo/host-runtime';
import { readPetDispatchMessage, type PetDispatchLifecycleEvent } from './contracts';
import { copyPetInvocationScope, withPetInvocationContext, type PetInvocationScope } from './petInvocationContext';

type Source = Omit<PetDispatchLifecycleEvent, 'state'>;
type Publish = (event: PetDispatchLifecycleEvent) => void;

export function observeDispatch(petId: string, source: Source, input: InvocationInputContext,
  persist: ReviewTarget['persist'], publish: Publish, previousInterrupt?: string): TurnObserver {
  const { dispatchId, sessionId, scope, sourceMessageId, request } = source;
  const failed = (error: unknown) => publish({
    ...source, state: 'failed', error: error instanceof Error ? error.message : 'internal error',
  });
  publish({ ...source, state: 'running' });
  return {
    input,
    within: run => withPetInvocationContext({ petId, dispatchId, sessionId, scope }, run),
    event(event) {
      const message = readPetDispatchMessage(event);
      if (message) publish({ ...source, state: 'message', message });
    },
    failed,
    settled(result) {
      const { outcome, pendingInterrupt, reply } = result;
      if (previousInterrupt && pendingInterrupt === null) persist(null);
      if (pendingInterrupt && (outcome === 'waiting' || (previousInterrupt && pendingInterrupt.interruptId !== previousInterrupt))) {
        persist({ interruptId: pendingInterrupt.interruptId, dispatchId, request,
          ...(scope ? { scope } : {}), ...(sourceMessageId ? { sourceMessageId } : {}), ...input });
      }
      if (outcome === 'failed' || outcome === 'fatal_failed') return failed(result.error);
      publish({ ...source, state: outcome, ...(reply === undefined ? {} : { reply }),
        ...(outcome === 'waiting' ? { pendingInterrupt } : {}) });
    },
  };
}

export function attributeReviewDispatch(petId: string, target: ReviewTarget, publish: Publish, answerId: string = randomUUID()): TurnObserver | undefined {
  const { continuation, interruptId, requestId, sessionId, persist } = target;
  if (!continuation || continuation.interruptId !== interruptId) return;
  const { dispatchId, request, sourceMessageId, systemPromptSections, hint } = continuation;
  if (typeof dispatchId !== 'string' || !dispatchId.trim() || typeof request !== 'string') return;
  let scope: PetInvocationScope | undefined;
  let input: InvocationInputContext;
  try {
    if (continuation.scope !== undefined) scope = copyPetInvocationScope(continuation.scope as PetInvocationScope);
    input = snapshotInvocationContext({ systemPromptSections, hint });
  } catch { return; }
  return observeDispatch(petId, {
    dispatchId: answerId, resumesDispatchId: dispatchId, request, requestId, sessionId, scope,
    ...(scope && typeof sourceMessageId === 'string' && sourceMessageId ? { sourceMessageId } : {}),
  }, input, persist, publish, interruptId);
}
