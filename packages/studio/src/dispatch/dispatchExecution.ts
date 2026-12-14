import type {
  PetDispatchExecution,
  PetDispatchLifecycleEvent,
  PetDispatchQueueEntry,
  PetDispatchQueueSnapshot,
  PetDispatchTarget,
  PetStopDispatch,
} from './contracts';

/** Per-resident lifecycle observations. Queue order and selection always come from the Host. */
export class DispatchExecutionProjection {
  private readonly recent = new Map<string, PetDispatchExecution['recent'][number] & PetDispatchTarget>();
  private activeReview?: PetDispatchExecution['active'];
  private activeLifecycle?: { dispatchId: string; state: 'running' | 'settled'; requestId?: string };

  observe(event: PetDispatchLifecycleEvent, selectedDispatchId: string | undefined): void {
    const { dispatchId, sessionId, scope, origin, state, resumesDispatchId, sourceMessageId } = event;
    if (!sessionId || !scope || state === 'queued' || state === 'message') return;
    const previous = this.recent.get(dispatchId);
    this.recent.delete(dispatchId);
    if (state === 'running') {
      if (resumesDispatchId) {
        this.recent.delete(resumesDispatchId);
        this.activeReview = { dispatchId, sessionId, scope, resumesDispatchId, ...(sourceMessageId ? { sourceMessageId } : {}), enqueuedAt: new Date().toISOString() };
      }
      if (resumesDispatchId || selectedDispatchId === dispatchId) {
        this.activeLifecycle = { dispatchId, state, requestId: event.requestId };
      }
      return;
    }
    if (this.activeReview?.dispatchId === dispatchId) this.activeReview = undefined;
    if (selectedDispatchId === dispatchId || this.activeLifecycle?.dispatchId === dispatchId) {
      this.activeLifecycle = { dispatchId, state: 'settled' };
    }
    this.recent.set(dispatchId, { dispatchId, sessionId, scope, origin: origin ?? previous?.origin, state, resumesDispatchId, sourceMessageId });
    if (this.recent.size > 10) this.recent.delete(this.recent.keys().next().value!);
  }

  /** Only a live scoped dispatch can resolve to a Host request. Never follow a continuation to a newer turn. */
  runningRequestId(target: PetStopDispatch['target'], snapshot: PetDispatchQueueSnapshot) {
    const current = this.activeLifecycle;
    if (current?.state === 'running' && current.dispatchId === target.dispatchId
      && this.read(target, snapshot).active?.dispatchId === target.dispatchId) return current.requestId;
  }

  read(target: PetDispatchTarget, { activeDispatch, entries = [] }: PetDispatchQueueSnapshot): PetDispatchExecution {
    const matches = (item: Pick<PetDispatchQueueEntry, 'scope' | 'sessionId'>) =>
      item.sessionId === target.sessionId && item.scope?.namespace === target.scope.namespace && item.scope.id === target.scope.id;
    const selected = activeDispatch && matches(activeDispatch) ? activeDispatch : undefined;
    const lifecycle = this.activeLifecycle;
    const candidate = this.activeReview && matches(this.activeReview) ? this.activeReview : selected;
    const active = candidate && lifecycle?.state === 'running' && lifecycle.dispatchId === candidate.dispatchId
      ? { ...candidate, ...(lifecycle.requestId ? { requestId: lifecycle.requestId } : {}) } : undefined;
    return structuredClone({
      ...(active ? { active } : {}),
      queued: [
        ...(selected && selected.dispatchId !== lifecycle?.dispatchId ? [selected] : []),
        ...entries.filter(matches),
      ],
      recent: [...this.recent.values()].reverse().filter(matches).map(({ dispatchId, state, origin, resumesDispatchId, sourceMessageId }) =>
        ({ dispatchId, state, ...(origin ? { origin } : {}), ...(resumesDispatchId ? { resumesDispatchId } : {}),
          ...(sourceMessageId ? { sourceMessageId } : {}) })),
    });
  }
}
