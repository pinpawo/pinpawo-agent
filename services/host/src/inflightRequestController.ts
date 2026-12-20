import type { HostControlServerMessage } from './wire/protocol';
import type { AgentOperationEvent } from '@pinpawo/agent-session';
import {
  createInflightOperationRun,
  finishInflightOperations,
  type InflightOperationRun,
  type TerminalOperationPhase,
} from './inflightOperationRun';

type InflightInterruptMessage = Extract<
  HostControlServerMessage,
  { type: 'interrupting' }
>;

type InflightRequestControllerOptions<TKey> = {
  emitOperation: (key: TKey, event: AgentOperationEvent) => void;
  sendControl: (key: TKey, message: InflightInterruptMessage) => void;
};

type StartInflightRequestOptions = {
  observeOperation?: (event: AgentOperationEvent) => void;
};

type InterruptInflightRequestOptions = {
  requestId?: string;
};

export class InflightRequestController<TKey> {
  private readonly requests = new Map<TKey, Set<InflightOperationRun>>();
  private readonly hostOwned = new WeakSet<InflightOperationRun>();
  private readonly emitOperation: (key: TKey, event: AgentOperationEvent) => void;
  private readonly sendControl: (key: TKey, message: InflightInterruptMessage) => void;
  private readonly operationObservers = new WeakMap<
    InflightOperationRun,
    (event: AgentOperationEvent) => void
  >();

  constructor(options: InflightRequestControllerOptions<TKey>) {
    this.emitOperation = options.emitOperation;
    this.sendControl = options.sendControl;
  }

  get(key: TKey) {
    return [...(this.requests.get(key) ?? [])].at(-1) ?? null;
  }

  start(
    key: TKey,
    requestId: string,
    options: StartInflightRequestOptions = {},
  ) {
    const run = createInflightOperationRun(requestId);
    if (options.observeOperation) {
      this.operationObservers.set(run, options.observeOperation);
    }
    const runs = this.requests.get(key) ?? new Set<InflightOperationRun>();
    runs.add(run);
    this.requests.set(key, runs);
    return run;
  }

  clear(key: TKey, run: InflightOperationRun | null) {
    if (!run) {
      return;
    }
    this.operationObservers.delete(run);
    const runs = this.requests.get(key);
    runs?.delete(run);
    if (runs?.size === 0) {
      this.requests.delete(key);
    }
  }

  keepOnDisconnect(run: InflightOperationRun) {
    this.hostOwned.add(run);
  }

  disconnect(key: TKey) {
    // The transport has gone away, not the Host's accepted work.
    for (const run of this.requests.get(key) ?? []) {
      if (!this.hostOwned.has(run)) run.controller.abort();
    }
  }

  close() {
    // Each invocation still clears its own request after settlement.
    for (const runs of this.requests.values()) {
      for (const run of runs) run.controller.abort();
    }
  }

  finish(
    key: TKey,
    run: InflightOperationRun,
    phase: TerminalOperationPhase,
    error?: unknown,
  ) {
    finishInflightOperations(run, phase, (event) => {
      this.emitOperation(key, event);
      this.operationObservers.get(run)?.(event);
    }, error);
  }

  interrupt(key: TKey, options: InterruptInflightRequestOptions = {}) {
    const run = options.requestId
      ? [...(this.requests.get(key) ?? [])]
        .find((candidate) => candidate.requestId === options.requestId) ?? null
      : this.get(key);
    if (!run) {
      return null;
    }

    this.sendControl(key, {
      type: 'interrupting',
      requestId: run.requestId,
      message: 'interrupting',
    });
    run.stopRequested = true;
    run.controller.abort();
    return run;
  }

  /** Host control can stop a run without owning its transport connection. */
  interruptById(requestId: string) {
    for (const key of this.requests.keys()) {
      const run = this.interrupt(key, { requestId });
      if (run) return run;
    }
    return null;
  }
}
