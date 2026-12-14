import {
  ResidentPetOperationCancelledError,
  PetSessionReviewRefusedError,
  type GateSnapshot,
  type GateState,
  type HostTurnOutcome,
  type QueuedOperation,
  type ResidentPetCoordinatorOptions,
} from './contracts';

const STOP_WRITE_WAIT_MS = 30_000;

type RunningRequest = {
  sessionId?: string;
  requestId: string;
  interrupt: () => boolean;
  outcome?: HostTurnOutcome['outcome'];
};

function defaultLogError(message: string, error: unknown): void {
  console.error(message, error instanceof Error ? error.message : error);
}

/** One non-preemptive graph admission point shared by conversation and work. */
export class ResidentPetCoordinator {
  private readonly workQueue: QueuedOperation[] = [];
  /** Conversations currently holding the gate busy; they never enter a queue. */
  private conversations = 0;
  private reviewAnswer: Promise<void> | undefined;
  private readonly conversationHolds = new Set<Promise<void>>();
  private readonly listeners = new Set<(state: GateState) => void>();
  private readonly queueListeners = new Set<(snapshot: GateSnapshot) => void>();
  private readonly readSettledState: ResidentPetCoordinatorOptions['readSettledState'];
  private readonly hasActiveRun: NonNullable<ResidentPetCoordinatorOptions['hasActiveRun']>;
  private readonly logError: NonNullable<ResidentPetCoordinatorOptions['logError']>;
  private state: GateState;
  private active: Promise<void> | null = null;
  private activeOperation: GateSnapshot['activeOperation'] = null;
  private activeEntry: (QueuedOperation & { started?: boolean }) | undefined;
  private refreshing: Promise<GateState> | null = null;
  private closing = false;
  private runningRequest?: RunningRequest;
  private stopping: { entry?: QueuedOperation; release: AbortController; waiters: number; confirmed?: boolean } | undefined;
  /** Admission/refresh changes observed while an asynchronous scan owns the slot. */
  private schedulingVersion = 0;
  /** Reordering or replacing candidates invalidates the scan. Ordinary appends do not. */
  private orderVersion = 0;

  constructor(options: ResidentPetCoordinatorOptions) {
    this.state = options.initialState ?? 'open';
    this.readSettledState = options.readSettledState;
    this.hasActiveRun = options.hasActiveRun ?? (() => false);
    this.logError = options.logError ?? defaultLogError;
  }

  getState(): GateState {
    return this.state;
  }

  get selectedToken(): object | undefined {
    return this.activeEntry?.token;
  }

  /** Selection reserves the slot before the operation starts. Only that window is replaceable. */
  get unstartedToken(): object | undefined {
    return this.activeEntry?.started ? undefined : this.activeEntry?.token;
  }

  getQueueSnapshot(): GateSnapshot {
    const activeWork = this.activeEntry?.token;
    return {
      state: this.state,
      activeOperation: this.activeOperation,
      queuedConversations: this.conversations,
      queuedWork: this.workQueue.length,
      ...(this.workQueue.some(entry => entry.token) ? {
        entries: this.workQueue.flatMap(entry => entry.token ? [entry.token] : []),
      } : {}),
      ...(activeWork ? { activeWork } : {}),
    };
  }

  onStateChange(listener: (state: GateState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onQueueChange(listener: (snapshot: GateSnapshot) => void): () => void {
    this.queueListeners.add(listener);
    return () => this.queueListeners.delete(listener);
  }

  prioritize(token: object): boolean {
    if (this.stopping || this.closing) return false;
    const index = this.workQueue.findIndex(entry => entry.token === token);
    if (index < 0) return false;
    if (index > 0) {
      this.workQueue.unshift(...this.workQueue.splice(index, 1));
      this.orderVersion++;
      this.schedulingVersion++;
      this.publishQueueSnapshot();
    }
    return true;
  }

  async holdForConversation<T>(operation: () => Promise<T>): Promise<T> {
    while (this.reviewAnswer) await this.reviewAnswer;
    return this.holdConversationGate(operation);
  }

  private async holdConversationGate<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing) {
      throw new ResidentPetOperationCancelledError('Resident Pet Host is closing.');
    }
    // Claim both admission and lifetime synchronously, including the wait for
    // active work. Close cancels a hold that has not started its work.
    this.conversations += 1;
    let release!: () => void;
    const settled = new Promise<void>(resolve => { release = resolve; });
    this.conversationHolds.add(settled);
    try {
      try {
        while (this.active) await this.active;
      } catch {
        // The active operation's own caller owns its failure.
      }
      if (this.closing) {
        throw new ResidentPetOperationCancelledError('Resident Pet Host is closing.');
      }
      let wait;
      while ((wait = this.workWriteBarrier())) await wait;
      this.setState('busy');
      this.publishQueueSnapshot();
      if (this.closing) {
        throw new ResidentPetOperationCancelledError('Resident Pet Host is closing.');
      }
      return await operation();
    } finally {
      this.conversations -= 1;
      try {
        if (this.conversations === 0) {
          this.publishQueueSnapshot();
          // Await refresh before releasing the lifetime hold, including when
          // the operation failed. Close itself must not start another read.
          if (!this.closing) {
            try {
              await this.refreshState();
            } catch (error) {
              this.logError('[resident-pet] failed to refresh state after a conversation:', error);
            }
          }
        }
      } finally {
        this.conversationHolds.delete(settled);
        release();
      }
    }
  }

  /** Admit outside FIFO, with the same Pet gate held from validation through settlement. */
  async submitReviewAnswer(
    resume: (admit: () => void) => Promise<void>,
  ): Promise<{ completion: Promise<void> }> {
    if (this.reviewAnswer || this.conversations > 0 || this.hasActiveRun()) {
      throw new PetSessionReviewRefusedError(
        'session_busy',
        'This Pet is running another turn. Wait for it to finish, then answer the current review.',
      );
    }
    let admit!: () => void;
    let refuse!: (error: unknown) => void;
    const admitted = new Promise<void>((resolve, reject) => { admit = resolve; refuse = reject; });
    let release!: () => void;
    this.reviewAnswer = new Promise<void>(resolve => { release = resolve; });
    const completion = this.holdConversationGate(async () => {
      await resume(() => {
        if (this.closing) throw new ResidentPetOperationCancelledError('Resident Pet Host is closing.');
        admit();
      });
    }).finally(() => {
      this.reviewAnswer = undefined;
      // An answer holds the conversation gate outside the work queue. Only
      // its completion can release its stop, even if a refresh ran mid-turn.
      if (this.stopping && !this.stopping.entry) {
        this.releaseStopBarrier();
        this.drain();
      }
      release();
    });
    // Before admission, return validation errors to the caller. Afterwards the
    // caller owns completion (Studio returns 202; the TUI awaits the outcome).
    void completion.then(
      () => refuse(new ResidentPetOperationCancelledError('Review answer was not admitted.')),
      refuse,
    );
    await admitted;
    return { completion };
  }

  isSelected(operation: QueuedOperation['run']): boolean {
    return !this.closing && this.activeEntry?.run === operation;
  }

  submitWork(
    operation: () => Promise<void>,
    ready?: () => Promise<boolean>,
    controls: Omit<QueuedOperation, 'kind' | 'run' | 'ready'> = {},
  ): void {
    this.assertWorkWritable();
    this.schedulingVersion++;
    this.workQueue.push({ kind: 'work', run: operation, ready, ...controls });
    this.publishQueueSnapshot();
    this.drain();
    // A pending review can be resolved through a reconnect or another
    // session client. Do not let the queue keep that old settled state and
    // strand later work behind it.
    void this.refreshState().catch((error) => {
      this.logError('[resident-pet] failed to refresh work admission state:', error);
    });
  }

  /** Bind exact control to the lifetime and result of this one observed turn. */
  async runRequest(
    sessionId: string | undefined,
    requestId: string,
    interrupt: () => boolean,
    execute: () => Promise<HostTurnOutcome>,
  ): Promise<HostTurnOutcome> {
    const request: RunningRequest = { sessionId, requestId, interrupt };
    this.runningRequest = request;
    try {
      const result = await execute();
      request.outcome = result.outcome;
      return result;
    } finally {
      this.runningRequest = undefined;
    }
  }

  /** Only an accepted interruption may discard pending tokens. Return the exact turn's outcome after the gate releases. */
  async stopRequest(sessionId: string, requestId: string, discardPending: readonly object[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const request = this.runningRequest;
    if (!request || request.sessionId !== sessionId || request.requestId !== requestId
      || !this.beginStop(request.interrupt, discardPending)) return;
    let wait;
    while ((wait = this.workWriteBarrier(signal))) await wait;
    return request.outcome;
  }

  stopWork(token: object): boolean {
    const entry = this.activeEntry;
    return !!entry?.stop && entry.token === token && this.beginStop(entry.stop, []);
  }

  private beginStop(interrupt: () => boolean, discardPending: readonly object[]): boolean {
    if (this.closing || this.stopping || (!this.activeEntry && !this.reviewAnswer)) return false;
    // Cancellation notifies listeners synchronously. Fence writes before asking
    // the Agent to stop, including writes from those listeners.
    this.stopping = { entry: this.activeEntry, release: new AbortController(), waiters: 0 };
    let accepted = false;
    try {
      accepted = interrupt();
      if (accepted && discardPending.length) {
        // Only explicitly selected pending work is discarded. This writes
        // under the stop barrier, before callbacks or admission can drain it.
        const tokens = new Set(discardPending);
        const removed = this.workQueue.filter(item => item.token && tokens.has(item.token));
        for (const item of removed) this.workQueue.splice(this.workQueue.indexOf(item), 1);
        if (removed.length) {
          this.schedulingVersion++;
          for (const item of removed) {
            try { item.onSuperseded?.(); } catch (error) {
              this.logError('[resident-pet] discarded work observer failed:', error);
            }
          }
          this.publishQueueSnapshot();
        }
      }
      return accepted;
    } finally {
      if (!accepted) this.releaseStopBarrier();
    }
  }

  /** Publish no intermediate queue snapshot between invalidating old input and admitting its replacement. */
  replacePending(entry: Omit<QueuedOperation, 'kind'>, tokens: readonly object[]): void {
    this.assertWorkWritable();
    const expected = new Set(tokens);
    const selected = this.unstartedToken;
    const revoke = selected && expected.has(selected) ? this.activeEntry : undefined;
    const removed = this.workQueue.filter(item => item.token && expected.has(item.token));
    if (!expected.size || expected.size !== tokens.length || removed.length + (revoke ? 1 : 0) !== expected.size) {
      throw new Error('Pending work changed before replacement.');
    }
    for (const item of removed) this.workQueue.splice(this.workQueue.indexOf(item), 1);
    if (revoke) {
      this.activeEntry = undefined;
      this.activeOperation = null;
      removed.unshift(revoke);
    }
    this.workQueue.push({ ...entry, kind: 'work' });
    this.orderVersion++;
    this.schedulingVersion++;
    for (const item of removed) item.onSuperseded?.();
    this.publishQueueSnapshot();
    void this.refreshState().catch(error => this.logError('[resident-pet] failed to refresh work admission state:', error));
  }

  /** Check the exact target without reserving the gate, then claim it without an intervening await. */
  async submitWorkIfIdle(
    operation: () => Promise<void>,
    options: {
      signal?: AbortSignal;
      ready: () => Promise<boolean>;
      token: object;
      claim: () => void;
      onAdmitted: () => void;
      stop?: QueuedOperation['stop'];
      confirmStop?: QueuedOperation['confirmStop'];
      onSuperseded?: QueuedOperation['onSuperseded'];
    },
  ): Promise<boolean> {
    let wait;
    while ((wait = this.workWriteBarrier(options.signal))) await wait;
    if (!this.isWorkSlotIdle()) return false;
    const version = this.schedulingVersion;
    // A turn might have started and already finished while reading the
    // checkpoint. Do not use readiness observed before intervening work.
    const ready = await options.ready();
    while ((wait = this.workWriteBarrier(options.signal))) await wait;
    if (!ready || version !== this.schedulingVersion || !this.isWorkSlotIdle()) return false;
    options.claim();
    this.schedulingVersion++;
    this.startWork({
      kind: 'work', run: operation, token: options.token, stop: options.stop, confirmStop: options.confirmStop,
      onSuperseded: options.onSuperseded,
    });
    options.onAdmitted();
    return true;
  }

  /** Wait outside the work queue. Call again after each await before writing. */
  workWriteBarrier(signal?: AbortSignal): Promise<void> | undefined {
    signal?.throwIfAborted();
    if (this.closing) throw new ResidentPetOperationCancelledError('Resident Pet Host is closing.');
    const stop = this.stopping;
    if (!stop) return;
    stop.waiters++;
    this.retryStopConfirmation();
    const timeout = AbortSignal.timeout(STOP_WRITE_WAIT_MS);
    const wake = AbortSignal.any([stop.release.signal, timeout, ...(signal ? [signal] : [])]);
    return new Promise<void>(resolve => {
      if (wake.aborted) resolve();
      else wake.addEventListener('abort', () => resolve(), { once: true });
    }).then(() => {
      signal?.throwIfAborted();
      if (timeout.aborted && wake.reason === timeout.reason) {
        throw new DOMException('Timed out waiting for Work Stop settlement.', 'TimeoutError');
      }
    }).finally(() => { stop.waiters--; });
  }

  private retryStopConfirmation(): void {
    if (!this.active && !this.refreshing && this.stopping?.entry && this.stopping.waiters) {
      void this.refreshState().catch(error => this.logError('[resident-pet] failed to confirm stopped state:', error));
    }
  }

  private assertWorkWritable(): void {
    if (this.closing) throw new ResidentPetOperationCancelledError('Resident Pet Host is closing.');
    if (this.stopping) throw new Error('Work write attempted before Stop settlement.');
  }

  private releaseStopBarrier(): void {
    const stop = this.stopping;
    this.stopping = undefined;
    stop?.release.abort();
  }

  private clearActive(): void {
    this.active = null;
    this.activeOperation = null;
    this.activeEntry = undefined;
    if (this.stopping?.confirmed) this.releaseStopBarrier();
    // Writes that were already waiting do not need a second caller to
    // trigger recovery. Refresh does not loop if this retry also fails.
    else this.retryStopConfirmation();
  }

  private isWorkSlotIdle(): boolean {
    return this.state === 'open' && !this.closing && !this.active && !this.refreshing &&
      this.conversations === 0 && this.workQueue.length === 0;
  }

  private reportWorkFailure(error: unknown): void {
    if (error instanceof ResidentPetOperationCancelledError) return;
    this.logError('[resident-pet] work execution failed:', error);
  }

  async refreshState(): Promise<GateState> {
    this.schedulingVersion++;
    if (this.active) return this.state;
    if (this.refreshing) return this.refreshing;
    const refreshing = Promise.resolve().then(async () => {
      try {
        const next = await this.readNextSettledState();
        this.setState(next);
        return next;
      } catch (error) {
        this.setState('blocked');
        throw error;
      }
    });
    this.refreshing = refreshing;
    try {
      const next = await refreshing;
      if (this.stopping?.entry) this.releaseStopBarrier();
      return next;
    } finally {
      if (this.refreshing === refreshing) this.refreshing = null;
      this.drain();
    }
  }

  async close(): Promise<void> {
    if (!this.closing) {
      this.closing = true;
      this.releaseStopBarrier();
      this.workQueue.length = 0;
      this.publishQueueSnapshot();
    }
    // Execution failures belong to their callers, not to resource cleanup.
    await Promise.allSettled([this.active, this.refreshing, ...this.conversationHolds]);
  }

  private drain(): void {
    // A conversation holding the gate keeps work waiting, same as an
    // active work does.
    if (this.active || this.refreshing || this.closing || this.stopping || this.conversations > 0) return;
    if (this.workQueue.some((entry) => entry.ready)) {
      // Own the single slot while checking targets. Waiting sessions stay queued;
      // another session may run, but no two executions overlap.
      const schedulingVersion = this.schedulingVersion;
      let ran = false;
      let blocked = false;
      const active = Promise.resolve().then(async () => {
        const orderVersion = this.orderVersion;
        for (const candidate of [...this.workQueue]) {
          if (this.closing || this.conversations > 0 || orderVersion !== this.orderVersion) return;
          let ready: boolean;
          try { ready = candidate.ready ? await candidate.ready() : (await this.readNextSettledState()) === 'open'; }
          catch (error) {
            // A failed read says nothing about the work itself. Keep it queued and
            // report the gate blocked, as a failed settled-state refresh does; the
            // next admission or refresh scans again.
            blocked = true;
            this.logError('[resident-pet] failed to read work readiness:', error);
            continue;
          }
          // Readiness doesn't reserve the candidate. A new order triggers a fresh scan in finally.
          if (this.closing || this.conversations > 0 || orderVersion !== this.orderVersion) return;
          if (!ready) continue;
          // A concurrent supersede can invalidate a candidate during readiness.
          const index = this.workQueue.indexOf(candidate);
          if (index < 0) continue;
          this.workQueue.splice(index, 1);
          ran = true;
          this.activeOperation = candidate.kind;
          this.activeEntry = candidate;
          this.setState('busy');
          await this.run(candidate);
          return;
        }
        if (this.workQueue.length) this.setState(blocked ? 'blocked' : 'waiting');
      });
      this.active = active;
      void active.finally(() => {
        if (this.active === active) this.clearActive();
        this.publishQueueSnapshot();
        if (ran || this.schedulingVersion !== schedulingVersion) this.drain();
      });
      return;
    }
    const entry = this.state === 'open' ? this.workQueue.shift() : undefined;
    if (!entry) return;
    this.startWork(entry);
  }

  private startWork(entry: QueuedOperation): void {
    this.activeOperation = entry.kind;
    this.activeEntry = entry;
    const active = Promise.resolve().then(() => this.run(entry));
    this.active = active;
    this.setState('busy');
    void active.then(() => {
      if (this.active === active) {
        this.clearActive();
        this.publishQueueSnapshot();
      }
      this.drain();
    });
  }

  private async run(entry: QueuedOperation): Promise<void> {
    if (this.closing) return;
    let operationError: unknown;
    try {
      // A replacement may have revoked the selection before this microtask.
      if (this.activeEntry === entry) {
        this.activeEntry.started = true;
        await entry.run();
      }
    } catch (error) {
      operationError = error;
    }
    try {
      this.setState(await this.readNextSettledState());
      if (this.stopping) this.stopping.confirmed = true;
    } catch (error) {
      this.setState('blocked');
      if (operationError === undefined) operationError = error;
      else this.logError('[resident-pet] failed to refresh settled state:', error);
    }
    if (operationError !== undefined) this.reportWorkFailure(operationError);
  }

  private async readNextSettledState(): Promise<Exclude<GateState, 'busy'>> {
    await this.stopping?.entry?.confirmStop?.();
    const next = await this.readSettledState();
    if (next === 'busy') {
      throw new Error('Resident Pet remained busy after its active operation settled.');
    }
    return next;
  }

  private setState(next: GateState): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of this.listeners) {
      try {
        listener(next);
      } catch (error) {
        this.logError('[resident-pet] state listener failed:', error);
      }
    }
    // The active operation clears immediately after its settled state is read.
    // Publish that single coherent snapshot from the completion callback instead
    // of briefly reporting an idle state while an operation is still active.
    if (this.active && next !== 'busy') return;
    this.publishQueueSnapshot();
  }

  private publishQueueSnapshot(): void {
    const snapshot = this.getQueueSnapshot();
    for (const listener of this.queueListeners) {
      try {
        listener(snapshot);
      } catch (error) {
        this.logError('[resident-pet] queue listener failed:', error);
      }
    }
  }
}
