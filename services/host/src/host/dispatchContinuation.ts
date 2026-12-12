import type { RunReviewTurn } from '../agent/serverChatHandler';
import type { runAgentSessionTurn } from '../agent/chatSessionAdapter';
import type { ServerTuiSessionService } from '../session/serverTuiSessions';
import { PetSessionReviewRefusedError, readPetDispatchMessage, type PetDispatchLifecycleEvent } from './contracts';
import type { ResidentPetCoordinator } from './residentPetCoordinator';
import { withPetInvocationContext, withoutPetInvocationContext } from './petInvocationContext';
import { withInvocationContext } from './invocationSystemContext';

/** Attribute a validated review resume without interpreting Agent state. */
export function attributeReviewDispatch(options: {
  petId: string;
  sessions: Pick<ServerTuiSessionService, 'setPendingDispatch'>;
  coordinator: ResidentPetCoordinator;
  publishLifecycle: (event: PetDispatchLifecycleEvent) => void;
  run: typeof runAgentSessionTurn;
}): RunReviewTurn {
  const { petId, sessions, coordinator, publishLifecycle, run } = options;
  return async (session, request, execute, admission) => {
    const suspended = session.pendingDispatch;
    // Only a verified interactive root can resume without Dispatch. Both
    // callers of a dispatched run continue it in the original scope.
    if (!suspended && admission.source === 'interactive' && admission.runId
      && session.standaloneRunId === admission.runId) return execute();
    // A prebound root may pause before the interrupt refinement was saved.
    // An older exact interrupt record is also authoritative on its own.
    if (!suspended || session.standaloneRunId !== undefined
      || (suspended.runId !== undefined && suspended.runId !== admission.runId)
      || (suspended.interruptId !== undefined && suspended.interruptId !== request.resume.interruptId)
      || (!suspended.runId && !suspended.interruptId)) {
      throw new PetSessionReviewRefusedError('review_closed',
        'Cannot verify the original Dispatch for this review. The decision was not applied.');
    }
    return coordinator.runReviewDispatch(
      {
        resumesDispatchId: suspended.dispatchId, scope: suspended.scope,
        ...(suspended.sourceMessageId ? { sourceMessageId: suspended.sourceMessageId } : {}),
        request: suspended.request, requestId: request.requestId, sessionId: session.id,
      },
      publishLifecycle,
      async (dispatchId, report) => {
        const result = await execute((turn) => withoutPetInvocationContext(() =>
          withPetInvocationContext(
            { petId, dispatchId, sessionId: session.id, ...(suspended.scope ? { scope: suspended.scope } : {}) },
            () => run({
              ...turn,
              setup: withInvocationContext(turn.setup, suspended),
              emitEvent: (event) => {
                const message = readPetDispatchMessage(event);
                if (message) report({ state: 'message', message });
                turn.emitEvent(event);
              },
            }),
          ),
        ));
        const { outcome, pendingInterrupt, reply, error } = result;
        if (pendingInterrupt === null) {
          sessions.setPendingDispatch(session.id, null);
        } else if (pendingInterrupt && (outcome === 'waiting' || pendingInterrupt.interruptId !== request.resume.interruptId)) {
          sessions.setPendingDispatch(session.id, {
            ...suspended, ...(admission.runId ? { runId: admission.runId } : {}),
            dispatchId, interruptId: pendingInterrupt.interruptId,
          });
        }
        if (outcome === 'failed' || outcome === 'fatal_failed') {
          report({ state: 'failed', error: error instanceof Error ? error.message : 'internal error' });
        } else {
          report({ state: outcome, ...(reply === undefined ? {} : { reply }),
            ...(outcome === 'waiting' ? { pendingInterrupt } : {}),
          });
        }
        return result;
      },
    );
  };
}
