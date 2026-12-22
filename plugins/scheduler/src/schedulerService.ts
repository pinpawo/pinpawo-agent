import { createHash, randomUUID } from 'node:crypto';
import type { Schedule, ScheduleEvent, ScheduleFields, ScheduleReceipt, ScheduleStore, ScheduleTransition } from './store/scheduleStore';

export type { Schedule, ScheduleEvent, ScheduleReceipt, ScheduleStatus } from './store/scheduleStore';

export type ScheduleMutation = {
  schedule: Schedule;
  event: ScheduleEvent;
};

export class ScheduleConflictError extends Error {}

function nonEmpty(value: string, label: string, maxLength?: number): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`Scheduler ${label} must not be empty.`);
  if (maxLength !== undefined && normalized.length > maxLength) {
    throw new Error(`Scheduler ${label} must be at most ${maxLength} characters.`);
  }
  if (normalized.includes('\0')) throw new Error(`Scheduler ${label} contains a null character.`);
  return normalized;
}

function parseRunAt(value: string): string {
  // Date.parse alone accepts local times and silently rolls impossible days into the next month.
  const format = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i;
  const invalid = new Error('Scheduler runAt must be an ISO date with a time and UTC offset.');
  if (!format.test(value)) throw invalid;
  const timestamp = Date.parse(value);
  const day = value.slice(0, 10);
  if (!Number.isFinite(timestamp) || new Date(day).toISOString().slice(0, 10) !== day) throw invalid;
  const utc = new Date(timestamp).toISOString();
  if (utc.length !== 24) throw invalid; // Keep run_at sortable as text.
  return utc;
}

function parseExpectedUpdatedAt(value: string): number {
  const timestamp = value?.length === 24 ? Date.parse(value) : NaN;
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== value) {
    throw new Error('Scheduler expectedUpdatedAt must be the updatedAt from the schedule.');
  }
  return timestamp;
}

function scheduleFields(input: ScheduleFields): ScheduleFields {
  return {
    petId: nonEmpty(input.petId, 'petId', 256),
    channelId: nonEmpty(input.channelId, 'channelId', 256),
    request: nonEmpty(input.request, 'request', 100_000),
    runAt: parseRunAt(input.runAt),
  };
}

/**
 * Schedule rules over a ScheduleStore: allowed transitions, claiming due
 * schedules, and recovery of runs interrupted by a restart. Notifications are
 * best effort after commit.
 */
export class SchedulerService {
  private readonly listeners = new Set<(mutation: ScheduleMutation) => void>();

  constructor(readonly store: ScheduleStore) {}

  subscribe(listener: (mutation: ScheduleMutation) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async create(input: ScheduleFields & { creationKey?: string }): Promise<Schedule> {
    const fields = scheduleFields(input);
    const key = input.creationKey;
    if (key !== undefined && (typeof key !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(key))) {
      throw new Error('Scheduler creationKey must be a UUID.');
    }
    const now = new Date().toISOString();
    const schedule: Schedule = {
      scheduleId: randomUUID(),
      ...fields,
      status: 'scheduled',
      createdAt: now,
      updatedAt: now,
    };
    const result = await this.store.transaction(async (store) => {
      if (key === undefined) {
        await store.insertSchedule(schedule);
      } else {
        if (!store.insertScheduleOnce) throw new Error('Scheduler store does not support creation keys.');
        // Compare with the original intent even if the schedule has since been edited.
        const intent = [fields.channelId, fields.petId, fields.request, fields.runAt];
        const hash = createHash('sha256').update(JSON.stringify(intent)).digest('hex');
        const existing = await store.insertScheduleOnce(schedule, key.toLowerCase(), hash);
        if (existing) {
          if (existing.hash !== hash) throw new ScheduleConflictError('Scheduler creationKey was used for a different schedule.');
          return { schedule: existing.schedule };
        }
      }
      const event = await store.appendEvent({ scheduleId: schedule.scheduleId, eventType: 'created', status: 'scheduled', occurredAt: now });
      return { schedule, event };
    });
    if (result.event) this.publish({ schedule, event: result.event });
    return result.schedule;
  }

  async edit(input: ScheduleFields & { scheduleId: string; expectedUpdatedAt: string }): Promise<Schedule> {
    const scheduleId = nonEmpty(input.scheduleId, 'scheduleId');
    const fields = scheduleFields(input);
    const { expectedUpdatedAt } = input;
    const previous = parseExpectedUpdatedAt(expectedUpdatedAt);
    // A second edit in the same millisecond must invalidate the first version too.
    const updatedAt = new Date(Math.max(Date.now(), previous + 1)).toISOString();
    const mutation = await this.store.transaction(async (store) => {
      if (!store.editSchedule) throw new Error('Scheduler store does not support editing.');
      const schedule = await store.editSchedule(scheduleId, expectedUpdatedAt, { ...fields, updatedAt });
      if (!schedule) throw new ScheduleConflictError('Schedule has changed or is no longer scheduled. Refresh before editing.');
      const event = await store.appendEvent({ scheduleId, eventType: 'edited', status: 'scheduled', occurredAt: updatedAt });
      return { schedule, event };
    });
    this.publish(mutation);
    return mutation.schedule;
  }

  async cancel(scheduleId: string, expectedUpdatedAt?: string): Promise<Schedule> {
    if (expectedUpdatedAt !== undefined) parseExpectedUpdatedAt(expectedUpdatedAt);
    return this.transition(scheduleId, 'cancelled', { from: 'scheduled', status: 'cancelled', expectedUpdatedAt });
  }

  /**
   * Claim the earliest due schedule. Another Studio on the same database may
   * claim it first; then the next one is tried.
   */
  async claimDue(now = new Date(), canClaim = () => true): Promise<Schedule | null> {
    const dueBy = now.toISOString();
    while (canClaim()) {
      const [due] = await this.store.listSchedules({ status: 'scheduled', dueBy, limit: 1 });
      if (!due) return null;
      const occurredAt = new Date().toISOString();
      const claimed = await this.store.transaction(async (store) => {
        // Shutdown may have started while selecting the candidate or waiting for the writer.
        if (!canClaim()) return null;
        if (!(await store.transition(due.scheduleId, {
          from: 'scheduled', expectedUpdatedAt: due.updatedAt, dueBy, status: 'dispatching', updatedAt: occurredAt,
        }))) return null;
        return store.appendEvent({ scheduleId: due.scheduleId, eventType: 'claimed', status: 'dispatching', occurredAt });
      });
      if (!claimed) continue;
      const schedule: Schedule = { ...due, status: 'dispatching', updatedAt: occurredAt };
      this.publish({ schedule, event: claimed });
      return schedule;
    }
    return null;
  }

  async markDispatched(scheduleId: string, receipt?: ScheduleReceipt): Promise<Schedule> {
    return this.transition(scheduleId, 'dispatched', { from: 'dispatching', status: 'dispatched', receipt });
  }

  async fail(scheduleId: string, note: string): Promise<Schedule> {
    return this.transition(scheduleId, 'failed', { from: 'dispatching', status: 'failed', note: nonEmpty(note, 'failure') });
  }

  async get(scheduleId: string): Promise<Schedule | null> {
    return (await this.store.getSchedule(nonEmpty(scheduleId, 'scheduleId'))) ?? null;
  }

  async snapshot(): Promise<{ schedules: Schedule[]; lastEventSequence: number }> {
    const [schedules, lastEventSequence] = await Promise.all([this.store.listSchedules(), this.store.lastEventSequence()]);
    return { schedules, lastEventSequence };
  }

  async events(after = 0, limit = 200): Promise<ScheduleEvent[]> {
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('Scheduler cursor is invalid.');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new Error('Scheduler event limit must be from 1 to 1000.');
    }
    return this.store.readEvents(after, limit);
  }

  /**
   * A schedule left dispatching by a stopped Studio may or may not have run;
   * it is marked failed rather than run twice.
   */
  async recoverInterrupted(): Promise<void> {
    for (const schedule of await this.store.listSchedules({ status: 'dispatching' })) {
      await this.markOutcomeUnknown(schedule.scheduleId, 'dispatch outcome unknown after restart');
    }
  }

  /** Never overwrite a committed receipt or publish a definite failure for uncertain work. */
  async markOutcomeUnknown(scheduleId: string, note: string, receipt?: ScheduleReceipt): Promise<void> {
    const occurredAt = new Date().toISOString();
    const event = await this.store.transaction(async (store) => {
      if (!(await store.transition(scheduleId, {
        from: 'dispatching', status: 'failed', note, outcomeUnknown: true, receipt, updatedAt: occurredAt,
      }))) return null;
      return store.appendEvent({ scheduleId, eventType: 'recovered', status: 'failed', note, occurredAt });
    });
    if (event) this.publish({ schedule: (await this.store.getSchedule(scheduleId))!, event });
  }

  private async transition(
    scheduleId: string,
    eventType: ScheduleEvent['eventType'],
    change: Omit<ScheduleTransition, 'updatedAt'>,
  ): Promise<Schedule> {
    const id = nonEmpty(scheduleId, 'scheduleId');
    const { from, status, expectedUpdatedAt, note } = change;
    if (expectedUpdatedAt === undefined) {
      const current = await this.store.getSchedule(id);
      if (!current) throw new Error(`Scheduler schedule "${id}" does not exist.`);
      if (current.status !== from) throw new Error(`Scheduler schedule "${id}" is ${current.status}.`);
    }
    const occurredAt = new Date().toISOString();
    const event = await this.store.transaction(async (store) => {
      const changed = await store.transition(id, { ...change, updatedAt: occurredAt });
      if (!changed && expectedUpdatedAt !== undefined) {
        throw new ScheduleConflictError('Schedule has changed or is no longer scheduled. Refresh before cancelling.');
      }
      if (!changed) throw new Error(`Scheduler schedule "${id}" changed concurrently.`);
      return store.appendEvent({ scheduleId: id, eventType, status, ...(note === undefined ? {} : { note }), occurredAt });
    });
    const schedule = (await this.store.getSchedule(id))!;
    this.publish({ schedule, event });
    return schedule;
  }

  private publish(mutation: ScheduleMutation): void {
    for (const listener of this.listeners) {
      try {
        listener(mutation);
      } catch (error) {
        console.error(
          '[scheduler] committed domain-event listener failed:',
          error instanceof Error ? error.message : error,
        );
      }
    }
  }
}
