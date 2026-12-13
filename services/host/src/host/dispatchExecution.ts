import type {
  PetDispatchExecution,
  PetDispatchLifecycleEvent,
  PetDispatchQueueEntry,
  PetDispatchQueueSnapshot,
  PetDispatchTarget,
} from './contracts';

/** Per-resident lifecycle observations. Queue order and selection always come from the Host. */
export class DispatchExecutionProjection {
  private readonly recent = new Map<string, PetDispatchExecution['recent'][number] & PetDispatchTarget>();
  private activeReview?: PetDispatchExecution['active'];
  private activeLifecycle?: { dispatchId: string; state: 'running' | 'settled' };

  observe(event: PetDispatchLifecycleEvent, selectedDispatchId: string | undefined): void {
    const { dispatchId, sessionId, scope, origin, state, resumesDispatchId, sourceMessageId } = event;
    if (!sessionId || !scope || state === 'queued' || state === 'message') return;
    const previous = this.recent.get(dispatchId);
    this.recent.delete(dispatchId);
    if (state === 'running') {
      if (resumesDispatchId) {
        this.recent.delete(resumesDispatchId);
        this.activeReview = { dispatchId, sessionId, scope, resumesDispatchId, ...(sourceMessageId ? { sourceMessageId } : {}), enqueuedAt: new Date().toISOString() };
      } else if (selectedDispatchId === dispatchId) this.activeLifecycle = { dispatchId, state };
      return;
    }
    if (this.activeReview?.dispatchId === dispatchId) this.activeReview = undefined;
    if (selectedDispatchId === dispatchId) this.activeLifecycle = { dispatchId, state: 'settled' };
    this.recent.set(dispatchId, { dispatchId, sessionId, scope, origin: origin ?? previous?.origin, state, resumesDispatchId, sourceMessageId });
    if (this.recent.size > 10) this.recent.delete(this.recent.keys().next().value!);
  }

  read(target: PetDispatchTarget, { activeDispatch, entries = [] }: PetDispatchQueueSnapshot): PetDispatchExecution {
    const matches = (item: Pick<PetDispatchQueueEntry, 'scope' | 'sessionId'>) =>
      item.sessionId === target.sessionId && item.scope?.namespace === target.scope.namespace && item.scope.id === target.scope.id;
    const selected = activeDispatch && matches(activeDispatch) ? activeDispatch : undefined;
    const lifecycle = this.activeLifecycle;
    const active = this.activeReview && matches(this.activeReview) ? this.activeReview
      : selected && lifecycle?.dispatchId === selected.dispatchId && lifecycle.state === 'running' ? selected : undefined;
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
