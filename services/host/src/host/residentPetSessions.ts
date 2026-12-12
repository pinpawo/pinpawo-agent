import { randomUUID } from 'node:crypto';
import type { AgentServerMessage } from '@pinpawo/agent-session';

import {
  PetSessionNotFoundError,
  type PetSessionPort,
  type PetSessionSnapshot,
} from './contracts';
import {
  readResidentPetRuntimeContext,
  type ResidentPetRuntime,
} from './runtimeContext';

function readSessionNotFound(error: unknown, sessionId: string): unknown {
  return (error as { code?: unknown } | null)?.code === 'session_not_found'
    ? new PetSessionNotFoundError(sessionId)
    : error;
}

/** Observe a specific Session without selecting it or owning a command port. */
export function createResidentPetSessions(runtime: ResidentPetRuntime): PetSessionPort {
  const context = readResidentPetRuntimeContext(runtime);
  const assertOpen = () => {
    if (context.isClosing()) throw new Error('Resident Pet sessions are closed.');
  };
  const readSnapshot = async (sessionId: string, timelineLimit?: number): Promise<PetSessionSnapshot> => {
    const currentReceipt = () => context.sessions.getSession(runtime.petId, sessionId)?.reviewDispatchReceipt;
    try {
      // A whole resume can start and finish during an asynchronous checkpoint
      // read, leaving no active run at either end. Do not pair an old pause
      // with a newly settled receipt. Only the Studio observation port joins them.
      for (let attempt = 0; attempt < 3; attempt++) {
        const receipt = currentReceipt();
        const snapshot = await context.localHandlers.readSessionSnapshot(sessionId, timelineLimit);
        if (receipt === currentReceipt()) {
          return receipt ? { ...snapshot, reviewDispatchReceipt: { ...receipt } } : snapshot;
        }
      }
      throw new Error('Review changed during Session observation. Refresh this Session.');
    } catch (error) {
      throw readSessionNotFound(error, sessionId);
    }
  };

  return {
    history: async (sessionId, query) => {
      assertOpen();
      try {
        return await context.localHandlers.readSessionHistory(sessionId, query);
      } catch (error) {
        throw readSessionNotFound(error, sessionId);
      }
    },
    snapshot: async (sessionId, options) => {
      assertOpen();
      return readSnapshot(sessionId, options?.timelineLimit);
    },
    observe: async (sessionId, listener, options) => {
      assertOpen();
      // Attach before reading, so a message published while the snapshot is
      // read is delivered after it instead of falling between the two.
      let buffered: AgentServerMessage[] | null = [];
      const detach = context.observeSession(sessionId, (message) => {
        if (buffered) buffered.push(message);
        else listener(message);
      });
      try {
        const snapshot = await readSnapshot(sessionId, options?.timelineLimit);
        listener({ type: 'session.snapshot.result', requestId: randomUUID(), snapshot });
        const pending = buffered;
        buffered = null;
        for (const message of pending) listener(message);
      } catch (error) {
        detach();
        throw error;
      }
      return detach;
    },
  };
}
