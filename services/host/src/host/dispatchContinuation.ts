import { randomUUID } from 'node:crypto';
import type { HostTurnOutcome, RunReviewTurn } from '../agent/serverChatHandler';
import type { runAgentSessionTurn } from '../agent/chatSessionAdapter';
import type { ServerTuiSessionService } from '../session/serverTuiSessions';
import { readPetDispatchMessage, type PetDispatchLifecycleEvent } from './contracts';
import { withPetInvocationContext, withoutPetInvocationContext } from './petInvocationContext';
import { withInvocationContext } from './invocationSystemContext';

/** Attribute a validated review resume without interpreting Agent state. */
export function attributeReviewDispatch(options: {
  petId: string;
  sessions: Pick<ServerTuiSessionService, 'setPendingDispatch'>;
  publishLifecycle: (event: PetDispatchLifecycleEvent) => void;
  run: typeof runAgentSessionTurn;
}): RunReviewTurn {
  const { petId, sessions, publishLifecycle, run } = options;
  return async (session, request, execute) => {
    const suspended = session.pendingDispatch;
    if (suspended?.interruptId !== request.resume.interruptId) return execute();

    const dispatchId = randomUUID();
    const source = {
      dispatchId, resumesDispatchId: suspended.dispatchId, scope: suspended.scope,
      ...(suspended.sourceMessageId ? { sourceMessageId: suspended.sourceMessageId } : {}),
      request: suspended.request, requestId: request.requestId, sessionId: session.id,
    };
    const reportFailure = (error: unknown) => publishLifecycle({
      ...source, state: 'failed', error: error instanceof Error ? error.message : 'internal error',
    });
    publishLifecycle({ ...source, state: 'running' });
    let result: HostTurnOutcome;
    try {
      result = await execute((turn) => withoutPetInvocationContext(() =>
        withPetInvocationContext(
          { petId, dispatchId, sessionId: session.id, ...(suspended.scope ? { scope: suspended.scope } : {}) },
          () => run({
            ...turn,
            setup: withInvocationContext(turn.setup, suspended),
            emitEvent: (event) => {
              const message = readPetDispatchMessage(event);
              if (message) publishLifecycle({ ...source, state: 'message', message });
              turn.emitEvent(event);
            },
          }),
        ),
      ));
      // Only a confirmed absence clears attribution. An unknown result or a
      // failed attempt at the same interrupt leaves its original owner intact.
      const { pendingInterrupt } = result;
      if (pendingInterrupt === null) {
        sessions.setPendingDispatch(session.id, null);
      } else if (pendingInterrupt && (result.outcome === 'waiting' || pendingInterrupt.interruptId !== suspended.interruptId)) {
        sessions.setPendingDispatch(session.id, { ...suspended, dispatchId, interruptId: pendingInterrupt.interruptId });
      }
    } catch (error) {
      reportFailure(error);
      throw error;
    }

    const { outcome, pendingInterrupt, reply, error } = result;
    if (outcome === 'failed' || outcome === 'fatal_failed') {
      reportFailure(error);
    } else {
      publishLifecycle({ ...source, state: outcome, ...(reply === undefined ? {} : { reply }),
        ...(outcome === 'waiting' ? { pendingInterrupt } : {}),
      });
    }
    return result;
  };
}
