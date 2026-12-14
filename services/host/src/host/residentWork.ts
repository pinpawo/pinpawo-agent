import { randomUUID } from 'node:crypto';
import { AsyncLocalStorageProviderSingleton } from '@langchain/core/singletons';
import type { Deliverable } from '@pinpawo/agent-contracts';
import type { AgentChannelSetup } from '../agent/agentChannel';
import type { runAgentSessionTurn } from '../agent/chatSessionAdapter';
import { projectPendingInterrupt } from '../conversation/pendingInterruptProjection';
import { withInvocationContext } from './invocationSystemContext';
import type { HostTurnOutcome, PersistTurnContinuation, TurnObserver } from './contracts';
import { readResidentPetRuntimeContext, type ResidentPetRuntime } from './runtimeContext';

type Runner = typeof runAgentSessionTurn;

export async function observeTurn(observer: TurnObserver, execute: (runner: Runner) => Promise<HostTurnOutcome>, run: Runner) {
  try {
    const result = await execute(turn => observer.within(async () => {
      turn.setup.input.signal?.throwIfAborted();
      const setup = withInvocationContext(turn.setup, observer.input);
      return run({
        ...turn,
        setup: { ...setup, input: {
          ...setup.input,
          onDelegationComplete: async () => {
            await setup.input.onDelegationComplete?.();
            setup.input.signal?.throwIfAborted();
          },
        } },
        emitEvent: event => {
          observer.event(event);
          turn.emitEvent(event);
        },
      });
    }));
    observer.settled(result);
    return result;
  } catch (error) {
    observer.failed(error);
    throw error;
  }
}

export function createResidentWork(runtime: ResidentPetRuntime) {
  const context = readResidentPetRuntimeContext(runtime);
  const { sessions, localHandlers, graphService, runtimeDeps, loadContext, coordinator, activeRuns } = context;
  const { petId } = runtime;
  const exists = (id: string) => !!sessions.getSession(petId, id);
  return {
    coordinator,
    close: context.close,
    exists,
    ensure(id: string, create: boolean) {
      return sessions.ensureSession(petId, id, create).id;
    },
    async ready(id: string) {
      const setup = sessions.buildSessionSetup(runtimeDeps.get(), await loadContext(petId), id);
      return !(await graphService.readThreadState(setup)).pendingInterrupt;
    },
    interrupt(id: string, expectedRequest?: string) {
      const run = activeRuns.read(id);
      if (run && (!expectedRequest || run.requestId === expectedRequest)) localHandlers.interruptRun(run.requestId);
    },
    prepare(options: {
      sessionId?: string;
      message: string;
      artifactReferences: readonly Deliverable[];
      start(requestId: string, persist: PersistTurnContinuation): TurnObserver;
      cancelled(): void;
    }) {
      const { sessionId, message, artifactReferences } = options;
      let executing: string | undefined;
      let stopped = false;
      let ended = false;
      let confirm: (() => Promise<void>) | undefined;
      const stop = () => {
        if (ended) return false;
        if (stopped) return true;
        stopped = true;
        if (executing && !localHandlers.interruptRun(executing)) stopped = false;
        return stopped;
      };
      const run = (): Promise<void> => AsyncLocalStorageProviderSingleton.runWithConfig({ callbacks: [] }, async () => {
        if (executing || ended || !coordinator.isSelected(run)) throw new Error('Turn not selected by the resident gate.');
        if (stopped) {
          ended = true;
          return options.cancelled();
        }
        const requestId = `host-${randomUUID()}`;
        const opened = sessionId ? context.openSessionPeer(sessionId) : null;
        let setup: AgentChannelSetup | undefined;
        const execute = async (): Promise<HostTurnOutcome> => {
          const observer = options.start(requestId, value => {
            const id = sessionId ?? sessions.findSessionByThread(petId, setup?.input.threadId)?.id;
            if (!id) throw new Error('A waiting turn has no session to resume from.');
            sessions.setContinuation(id, value);
          });
          if (stopped) {
            ended = true;
            const result = { outcome: 'interrupted' } as const;
            observer.settled(result);
            return result;
          }
          executing = requestId;
          return observeTurn({
            ...observer,
            settled(result) {
              ended = true;
              if (stopped && 'settlementFailed' in result && result.settlementFailed && setup) {
                const original = setup;
                confirm = async () => {
                  const pending = await graphService.settleAbortedRun(original);
                  confirm = undefined;
                  try {
                    observer.settled(pending ? { outcome: 'waiting', pendingInterrupt: projectPendingInterrupt(pending) } : result);
                  } catch (error) { observer.failed(error); }
                };
              } else observer.settled(result);
            },
          }, runner => localHandlers.runHostTurn(opened?.peer ?? context.hostPeer, {
            requestId, message, ...(artifactReferences.length ? { artifactReferences } : {}),
            runAgentTurn: turn => {
              setup = turn.setup;
              return runner(turn);
            },
          }, sessionId), context.runAgentTurn);
        };
        try {
          const result = await coordinator.runRequest(sessionId, requestId, stop, execute);
          if (result.outcome === 'failed' || result.outcome === 'fatal_failed') throw result.error ?? new Error('internal error');
        } finally {
          ended = true;
          opened?.release();
        }
      }, true);
      return { run, stop, confirmStop: async () => { await confirm?.(); } };
    },
  };
}
