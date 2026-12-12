import type { RunReviewTurn } from '../agent/serverChatHandler';
import type { ServerPeer } from '../wire/peer';
import { PetSessionReviewRefusedError, type PetDispatchLifecycleEvent, type PetDispatchMessage } from './contracts';
import type { ResidentReviewStore } from './reviewDispatch';
import type { ResidentPetRuntimeContext } from './runtimeContext';

/** Both resident transports continue a bound run in its original scope. */
export function attributeReviewDispatch(options: {
  reviews: ResidentReviewStore;
  coordinator: ResidentPetRuntimeContext['coordinator'];
  isInteractive: (peer: ServerPeer) => boolean;
  publishLifecycle: (event: PetDispatchLifecycleEvent) => void;
  dispatchRunner: ResidentPetRuntimeContext['dispatchRunner'];
}): RunReviewTurn {
  const { reviews, publishLifecycle, dispatchRunner } = options;
  return async ({ peer, session, requestId, interruptId, runId }, execute) => {
    const binding = reviews.read(session.id)?.binding;
    const owner = binding?.dispatch;
    if (!runId || !binding || (!owner && !options.isInteractive(peer))) {
      throw new PetSessionReviewRefusedError('review_closed', 'Cannot verify the original run for this review.');
    }
    if (!owner) {
      return execute({
        beforeResume: () => reviews.admit(session, { runId, requestId, interruptId }),
      });
    }

    const dispatchId = options.coordinator.allocateReviewDispatchId();
    const source = {
      dispatchId, resumesDispatchId: owner.dispatchId, requestId, sessionId: session.id,
      request: owner.request, scope: owner.scope,
      ...(owner.sourceMessageId ? { sourceMessageId: owner.sourceMessageId } : {}),
    };
    let admitted = false;
    let message: PetDispatchMessage | undefined;
    const result = await execute({
      beforeResume: () => {
        const settle = reviews.admit(session, { runId, requestId, interruptId, dispatchId, resumesDispatchId: owner.dispatchId });
        admitted = true;
        publishLifecycle({ ...source, state: 'running' });
        return settle;
      },
      runAgentTurn: dispatchRunner({ ...owner, dispatchId }, session.id, reply => { message = reply; }),
    });
    if (!admitted) return result;
    const { outcome, pendingInterrupt, reply, error } = result;
    if (outcome === 'failed' || outcome === 'fatal_failed') {
      publishLifecycle({ ...source, state: 'failed', error: error instanceof Error ? error.message : 'internal error' });
    } else {
      // Never deliver an uncommitted completion to Channel.
      if (outcome === 'completed' && message) publishLifecycle({ ...source, state: 'message', message });
      publishLifecycle({ ...source, state: outcome, ...(reply === undefined ? {} : { reply }),
        ...(outcome === 'waiting' ? { pendingInterrupt } : {}) });
    }
    return result;
  };
}
