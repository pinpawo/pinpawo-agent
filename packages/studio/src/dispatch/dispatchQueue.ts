import type { GateSnapshot, QueuedOperation, ResidentPetCoordinator } from 'pinpawo/host-runtime';
import {
  PetDispatchRefusedError, type PetDispatchQueueEntry, type PetDispatchQueueSnapshot, type PetDispatchTarget,
} from './contracts';

type Work = Omit<QueuedOperation, 'kind' | 'token'>;

export function matchesTarget(item: Pick<PetDispatchQueueEntry, 'sessionId' | 'scope'>, target: PetDispatchTarget) {
  return item.sessionId === target.sessionId && item.scope?.namespace === target.scope.namespace && item.scope.id === target.scope.id;
}

export class DispatchQueue {
  private readonly admitted = new Set<string>();
  private readonly entries = new WeakMap<object, PetDispatchQueueEntry>();

  constructor(private readonly gate: ResidentPetCoordinator) {}

  assertAvailable(id: string) {
    if (this.admitted.has(id)) throw new PetDispatchRefusedError('Dispatch ID has already been admitted.');
  }

  recordId(id: string) {
    this.assertAvailable(id);
    this.admitted.add(id);
  }

  get selectedId() {
    const token = this.gate.selectedToken;
    return token && this.entries.get(token)?.dispatchId;
  }

  private claim(entry: PetDispatchQueueEntry, token: object) {
    this.recordId(entry.dispatchId);
    this.entries.set(token, structuredClone(entry));
  }

  private project(snapshot: GateSnapshot): PetDispatchQueueSnapshot {
    const { state, activeOperation, queuedConversations, activeWork } = snapshot;
    const entries = snapshot.entries?.flatMap(token => this.entries.get(token) ?? []) ?? [];
    const activeDispatch = activeWork && this.entries.get(activeWork);
    return structuredClone({
      state, activeOperation: activeOperation === 'work' ? 'dispatch' : activeOperation,
      queuedConversations, queuedDispatches: entries.length,
      ...(entries.length ? { entries } : {}), ...(activeDispatch ? { activeDispatch } : {}),
    });
  }

  getQueueSnapshot() { return this.project(this.gate.getQueueSnapshot()); }

  onQueueChange(listener: (snapshot: PetDispatchQueueSnapshot) => void) {
    return this.gate.onQueueChange(snapshot => listener(this.project(snapshot)));
  }

  prioritize(target: PetDispatchTarget) {
    const token = this.gate.getQueueSnapshot().entries?.find(key => {
      const item = this.entries.get(key);
      return item && matchesTarget(item, target);
    });
    return !!token && this.gate.prioritize(token);
  }

  stop(id: string, target?: PetDispatchTarget) {
    const snapshot = this.gate.getQueueSnapshot();
    const token = snapshot.activeWork;
    const active = token && this.entries.get(token);
    if (!token || active?.dispatchId !== id || (target && !matchesTarget(active, target))) return false;
    return this.gate.stopWork(token);
  }

  stopRequest(sessionId: string, requestId: string, signal?: AbortSignal) {
    // Only discard pending work owned by this Pet's Studio queue.
    const discard = this.gate.getQueueSnapshot().entries?.filter(key => this.entries.has(key)) ?? [];
    return this.gate.stopRequest(sessionId, requestId, discard, signal);
  }

  submit(entry: PetDispatchQueueEntry, work: Work, { priority, replacement }: {
    priority?: boolean; replacement?: readonly string[];
  } = {}) {
    const token = {};
    if (!replacement) {
      this.claim(entry, token);
      const { run, ready, ...controls } = work;
      // The latest explicit choice goes before this Pet's pending Studio inputs, including prior choices.
      const beforeToken = priority ? this.gate.getQueueSnapshot().entries?.find(key => this.entries.has(key)) : undefined;
      this.gate.submitWork(run, ready, { ...controls, token, beforeToken });
      return;
    }
    const ids = new Set(replacement);
    const target = { sessionId: entry.sessionId!, scope: entry.scope! };
    const removed = this.gate.getQueueSnapshot().entries?.filter(key => {
      const item = this.entries.get(key);
      return item && ids.has(item.dispatchId) && matchesTarget(item, target);
    }) ?? [];
    if (!ids.size || ids.size !== replacement.length || removed.length !== ids.size) {
      throw new PetDispatchRefusedError('A dispatch to supersede is no longer pending in the target Session and scope.');
    }
    this.claim(entry, token);
    this.gate.replacePending({ ...work, token }, removed);
  }

  submitIfIdle(entry: PetDispatchQueueEntry, work: Work & { ready: () => Promise<boolean>; onAdmitted: () => void; signal?: AbortSignal }) {
    const token = {};
    return this.gate.submitWorkIfIdle(work.run, { ...work, token, claim: () => this.claim(entry, token) });
  }
}
