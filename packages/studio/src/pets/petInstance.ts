import { publicPet, type PetRow } from './store/petStore';
import type { StudioPet, StudioPetAssembler, StudioPetRegistration, StudioPetRuntime } from '../types';

/** Thrown for a request that names an unknown Pet or breaks a Pet rule. */
export class StudioPetError extends Error {
  constructor(message: string, readonly code: 'invalid' | 'exists' | 'not_found' | 'locked' | 'busy' | 'confirmation_required') {
    super(message);
    this.name = 'StudioPetError';
  }
}

/** The registration and runtime ports the Host lent Studio. */
export type LiveStudioPet = { registration: StudioPetRegistration; runtime: StudioPetRuntime };
/** Attach the Head resource to one live Pet for its existing lifetime. */
export type AttachPetHead = (pet: LiveStudioPet, signal: AbortSignal) => () => void;
type LifecycleKind = 'create' | 'restore' | 'close' | 'remove' | 'reopen';
type Transition = { kind: LifecycleKind; promise: Promise<StudioPet> };

/**
 * One Channel-owned identity and its resident lifecycle. Persisted markers are
 * deliberately not cached: each operation receives the registry's fresh record.
 */
export class PetInstance {
  private readonly identity: Readonly<Omit<StudioPetRegistration, 'name'>>;
  private resident: LiveStudioPet | undefined;
  private head: { controller: AbortController; dispose: () => void } | undefined;
  private transition: Transition | undefined;
  /** Failed/uncertain teardown is not permission to dispatch or reassemble. */
  private unavailable = false;

  constructor(pet: StudioPet, private readonly options: {
    assemble: StudioPetAssembler;
    attachHead?: AttachPetHead;
    canAttachHead?: () => boolean;
    onLive: (pet: LiveStudioPet) => void;
    onClosed: (petId: string) => void;
    onChange: (type: 'pet.closed' | 'pet.removed' | 'pet.reopened', pet: StudioPet) => void;
  }) {
    const { petId, definitionId, channelId, createdAt } = pet;
    this.identity = Object.freeze({ petId, definitionId, channelId, createdAt });
  }

  get petId(): string { return this.identity.petId; }
  get ownerChannelId(): string { return this.identity.channelId; }
  get live(): LiveStudioPet | undefined {
    return this.transition || this.unavailable ? undefined : this.resident;
  }
  get pending(): Promise<StudioPet> | undefined { return this.transition?.promise; }
  get needsRestore(): boolean { return !this.resident && !this.transition && !this.unavailable; }

  pendingFor(kind: LifecycleKind): Transition | undefined {
    if (this.transition && this.transition.kind !== kind) {
      throw new StudioPetError(`Pet "${this.petId}" has another lifecycle operation in progress.`, 'busy');
    }
    return this.transition;
  }

  /** Load an active persisted identity; restoration never inserts or rewrites it. */
  async restore(row: PetRow): Promise<void> {
    this.assertActivatable(row);
    await this.begin('restore', async () => {
      await this.activateRuntime(row);
      return publicPet(row);
    }).promise;
  }

  /** The registry must reserve the new identity in storage before calling. */
  async create(row: PetRow, persistClosed: (closed: StudioPet) => Promise<void>): Promise<void> {
    this.assertActivatable(row);
    await this.begin('create', async () => {
      try { await this.activateRuntime(row); }
      catch (error) {
        // Host history may already exist. Never recycle this identity; recovery
        // is explicit Reopen, and an uncertain cleanup retains its runtime.
        this.unavailable = true;
        await persistClosed(publicPet({ ...row, closedAt: new Date().toISOString() }));
        throw error;
      }
      return publicPet(row);
    }).promise;
  }

  private assertActivatable(row: PetRow): void {
    this.assertIdentity(row);
    if (row.closedAt || row.removedAt) throw new StudioPetError(`Pet "${this.petId}" is not active.`, 'invalid');
    if (!this.needsRestore) throw new StudioPetError(`Pet "${this.petId}" already has a resident lifecycle.`, 'busy');
  }

  private async activateRuntime({ name, responsibility }: PetRow, withHead = true): Promise<void> {
    const registration = { ...this.identity, name };
    const live = { registration, runtime: await this.options.assemble({ ...registration, ...(responsibility ? { responsibility } : {}) }) };
    this.resident = live;
    try {
      if (withHead) this.attachHead(live);
      this.options.onLive(live);
    }
    catch (error) {
      // onLive may have partially exposed this runtime. Fence admission and
      // retain its handle/observation until cleanup proves it actually stopped.
      this.unavailable = true;
      await this.stop();
      throw error;
    }
  }

  end(row: PetRow, kind: 'close' | 'remove', confirmStop: boolean, persist: (ended: StudioPet) => Promise<void>): { promise: Promise<StudioPet> } {
    this.assertIdentity(row);
    const pending = this.pendingFor(kind);
    if (pending) return pending;
    if (row.removedAt) {
      if (kind === 'close') throw new StudioPetError(`Pet "${this.petId}" was permanently removed.`, 'invalid');
      return { promise: Promise.resolve(publicPet(row)) };
    }
    // An older closed marker does not prove a failed-Reopen runtime stopped.
    if (kind === 'close' && row.closedAt && !this.resident) return { promise: Promise.resolve(publicPet(row)) };
    if (this.resident && !confirmStop) {
      throw new StudioPetError(`Confirm ${kind === 'remove' ? 'permanent removal' : 'temporary Close'}: stop current task and cancel inputs that have not started, retain history.`, 'confirmation_required');
    }
    // Stop observing before any asynchronous teardown, including while the
    // Host waits for accepted work to settle. Abort any in-flight decision and
    // dispose its Head before allowing the runtime to close.
    this.detachHead();
    return this.begin(kind, async () => {
      this.unavailable = true;
      // Fence admission first. Keep the handle if stop fails; commit only after
      // the Host confirms business settlement, including its unstarted queue.
      await this.stop();
      const ended = kind === 'remove' ? { ...row, removedAt: new Date().toISOString() }
        : { ...row, closedAt: new Date().toISOString() };
      const result = publicPet(ended);
      await persist(result);
      this.options.onChange(kind === 'remove' ? 'pet.removed' : 'pet.closed', result);
      return result;
    });
  }

  /** Whether this fresh record needs activation; all other outcomes are final or busy. */
  needsReopen(row: PetRow): boolean {
    this.assertIdentity(row);
    if (row.removedAt) throw new StudioPetError(`Pet "${this.petId}" was permanently removed and cannot reopen.`, 'invalid');
    if (this.unavailable && this.resident) {
      throw new StudioPetError(`Pet "${this.petId}" still has an unsettled runtime teardown. Stop it before reopening.`, 'busy');
    }
    if (!row.closedAt && this.unavailable) {
      throw new StudioPetError(`Pet "${this.petId}" has an unsettled lifecycle outcome. Check its state before retrying.`, 'busy');
    }
    return !!row.closedAt;
  }

  reopen(row: PetRow, persist: () => Promise<void>): { promise: Promise<StudioPet> } {
    this.assertIdentity(row);
    const pending = this.pendingFor('reopen');
    if (pending) return pending;
    if (!this.needsReopen(row)) return { promise: Promise.resolve(publicPet(row)) };
    const { closedAt: _closedAt, ...reopened } = row;
    return this.begin('reopen', async () => {
      await this.activateRuntime(row, false);
      try {
        await persist();
        // A closed Pet does not observe new messages until its Reopen is
        // committed. Shutdown can meanwhile disable subscriptions entirely.
        this.attachHead(this.resident!);
      }
      catch (error) {
        this.unavailable = true;
        // A failed/unknown write must clean up its replacement before a retry.
        // If cleanup fails, stop() retains the handle, even beside closedAt.
        await this.stop();
        throw error;
      }
      this.unavailable = false;
      const result = publicPet(reopened);
      this.options.onChange('pet.reopened', result);
      return result;
    });
  }

  assertRenameable(): void {
    if (this.transition) throw new StudioPetError(`Pet "${this.petId}" has a lifecycle operation in progress.`, 'busy');
  }

  rename(name: string): void {
    this.assertRenameable();
    if (this.resident) this.resident.registration.name = name;
  }

  /** Studio shutdown is not Close/Remove and never writes a lifecycle marker. */
  async shutdown(): Promise<void> {
    this.detachHead();
    const live = this.resident;
    this.resident = undefined;
    // Let registry shutdown detach every resident before any close callback.
    await Promise.resolve();
    if (live) {
      try { await live.runtime.close(); }
      finally { this.options.onClosed(this.petId); }
    }
  }

  private assertIdentity(row: PetRow): void {
    const { petId, definitionId, channelId, createdAt } = this.identity;
    if (row.petId !== petId || row.definitionId !== definitionId || row.channelId !== channelId || row.createdAt !== createdAt) {
      throw new StudioPetError(`Record does not belong to Pet "${this.petId}".`, 'invalid');
    }
  }

  private async stop(): Promise<void> {
    this.detachHead();
    const live = this.resident;
    await live?.runtime.close();
    if (live) {
      this.resident = undefined;
      this.options.onClosed(this.petId);
    }
  }

  /** Abort in-flight Head work, then dispose its attachment synchronously. */
  detachHead(): void {
    const head = this.head;
    this.head = undefined;
    if (!head) return;
    head.controller.abort();
    head.dispose();
  }

  private attachHead(live: LiveStudioPet): void {
    if (this.options.canAttachHead?.() === false || !this.options.attachHead) return;
    const controller = new AbortController();
    try {
      const dispose = this.options.attachHead(live, controller.signal);
      this.head = { controller, dispose };
    } catch (error) {
      controller.abort();
      throw error;
    }
  }

  private begin(kind: LifecycleKind, work: () => Promise<StudioPet>): Transition {
    const promise = Promise.resolve().then(work).finally(() => { this.transition = undefined; });
    this.transition = { kind, promise };
    void promise.catch(() => undefined);
    return this.transition;
  }
}
