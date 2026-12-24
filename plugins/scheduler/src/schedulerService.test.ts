import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { sql } from 'kysely';
import { createStudioStorage, type StudioStorageConfig } from '@pinpawo/studio-core';
import { createPglitePool } from '../../../tests/support/pglitePool';
import { ScheduleConflictError, SchedulerService, type ScheduleEvent } from './schedulerService';
import { KyselyScheduleStore, schedulerMigrations, type SchedulerDatabase } from './store/kysely';

const backends: Array<[string, () => StudioStorageConfig]> = [
  ['sqlite', () => ({ kind: 'sqlite', path: ':memory:' })],
  ['postgres', () => ({ kind: 'postgres', pool: createPglitePool() })],
];
const past = () => new Date(Date.now() - 1000).toISOString();

// Commit the other writer after any reads but before the pending transaction acquires the database.
function beforeNextWrite(service: SchedulerService, commit: () => Promise<unknown>) {
  const transaction = service.store.transaction.bind(service.store);
  service.store.transaction = async work => {
    service.store.transaction = transaction;
    await commit();
    return transaction(work);
  };
}

for (const [backend, config] of backends) {
  async function withServices(run: (open: () => Promise<SchedulerService>) => Promise<void>) {
    const storage = createStudioStorage(config());
    try {
      // Each service is a Studio process sharing the one database.
      await run(async () => new SchedulerService(new KyselyScheduleStore(
        await storage.open<SchedulerDatabase>('scheduler', schedulerMigrations(storage.dialect)),
      )));
    } finally { await storage.close(); }
  }

  test(`${backend}: a schedule moves scheduled, dispatching, dispatched with one event per step and keeps its receipt`, () => withServices(async (open) => {
    const service = await open();
    const seen: string[] = [];
    service.subscribe(({ event }) => seen.push(event.eventType));
    const schedule = await service.create({ petId: ' worker ', channelId: 'ops', request: 'report', runAt: past() });
    assert.deepEqual([schedule.petId, schedule.channelId, schedule.status], ['worker', 'ops', 'scheduled']);
    await assert.rejects(service.create({ petId: 'worker', channelId: 'ops', request: 'x', runAt: 'later' }), /ISO date/);
    await assert.rejects(service.markDispatched(schedule.scheduleId), /is scheduled/);
    assert.equal(await service.claimDue(new Date(Date.now() - 60_000)), null, 'not due yet');

    let accepting = true;
    const pending = service.claimDue(new Date(), () => accepting);
    accepting = false;
    assert.equal(await pending, null, 'shutdown during selection leaves the schedule pending');
    const claimed = await service.claimDue();
    assert.equal(claimed?.status, 'dispatching');
    assert.equal(await service.claimDue(), null);
    const done = await service.markDispatched(schedule.scheduleId, { invocationId: 'inv-1', sessionId: 's-1' });
    assert.deepEqual([done.status, done.receipt], ['dispatched', { invocationId: 'inv-1', sessionId: 's-1' }]);
    await assert.rejects(service.cancel(schedule.scheduleId), /is dispatched/);

    const later = await service.create({ petId: 'worker', channelId: 'ops', request: 'later', runAt: new Date(Date.now() + 60_000).toISOString() });
    assert.equal((await service.cancel(later.scheduleId)).status, 'cancelled');

    assert.deepEqual(seen, ['created', 'claimed', 'dispatched', 'created', 'cancelled']);
    const events = await service.events();
    assert.deepEqual(events.map(event => event.eventType), seen);
    assert.deepEqual((await service.events(events[2]!.sequence, 1)).map(event => event.eventType), ['created']);
    const snapshot = await service.snapshot();
    assert.equal(snapshot.lastEventSequence, events.at(-1)!.sequence);
    assert.deepEqual(snapshot.schedules.map(item => item.status), ['dispatched', 'cancelled']);
    await assert.rejects(service.events(-1), /cursor/);
    await assert.rejects(service.events(0, 1001), /limit/);
  }));

  test(`${backend}: two Studios on one database claim a due schedule once`, () => withServices(async (open) => {
    const [a, b] = [await open(), await open()];
    for (let index = 0; index < 4; index++) await a.create({ petId: 'worker', channelId: 'ops', request: `job ${index.toString()}`, runAt: past() });
    const claimed: string[] = [];
    await Promise.all([a, b].map(async (service) => {
      for (let next = await service.claimDue(); next; next = await service.claimDue()) claimed.push(next.scheduleId);
    }));
    assert.equal(claimed.length, 4);
    assert.equal(new Set(claimed).size, 4);
  }));

  test(`${backend}: concurrent creation retries keep one intent through edits and cancellation`, () => withServices(async (open) => {
    const [a, b] = [await open(), await open()];
    const input = {
      petId: 'worker', channelId: 'ops', request: ' report ', runAt: '2035-08-01T09:00:00+08:00', creationKey: randomUUID(),
    };
    const published: string[] = [];
    for (const service of [a, b]) service.subscribe(({ event }) => published.push(event.eventType));
    const [first, retry] = await Promise.all([
      a.create(input),
      b.create({ ...input, request: 'report', runAt: '2035-08-01T01:00:00Z', creationKey: input.creationKey.toUpperCase() }),
    ]);
    assert.deepEqual(retry, first);
    assert.equal('creationKey' in first, false);
    const edit = { ...first, expectedUpdatedAt: first.updatedAt, request: 'revised' };
    const edited = await a.edit(edit);
    assert.ok(edited.updatedAt > first.updatedAt);
    assert.equal(edited.createdAt, first.createdAt);
    await assert.rejects(b.edit(edit), ScheduleConflictError);
    assert.deepEqual(await b.create(input), edited);
    for (const change of [{ request: 'revised' }, { petId: 'other' }, { channelId: 'other' }, { runAt: past() }]) {
      await assert.rejects(a.create({ ...input, ...change }), ScheduleConflictError);
    }
    const cancelled = await b.cancel(first.scheduleId);
    await assert.rejects(a.edit({ ...edit, expectedUpdatedAt: cancelled.updatedAt }), ScheduleConflictError);
    assert.deepEqual(await (await open()).create(input), cancelled);
    assert.deepEqual(published, ['created', 'edited', 'cancelled']);
    assert.deepEqual((await a.events()).map(({ eventType }) => eventType), published);
    assert.deepEqual((await a.snapshot()).schedules, [cancelled]);
    assert.notEqual((await b.create({ ...input, creationKey: randomUUID() })).scheduleId, first.scheduleId);
  }));

  test(`${backend}: edit and versioned cancellation each invalidate a pending write`, () => withServices(async (open) => {
    const [editor, canceller] = [await open(), await open()];
    const published: ScheduleEvent[] = [];
    for (const service of [editor, canceller]) service.subscribe(({ event }) => published.push(event));
    const original = await editor.create({ petId: 'worker', channelId: 'ops', request: 'report', runAt: past() });
    const { scheduleId, updatedAt } = original;
    beforeNextWrite(canceller, () => editor.edit({ ...original, request: 'revised', expectedUpdatedAt: updatedAt }));
    await assert.rejects(canceller.cancel(scheduleId, updatedAt), ScheduleConflictError);
    const edited = await canceller.get(scheduleId);
    assert.ok(edited && edited.status === 'scheduled' && edited.request === 'revised');

    beforeNextWrite(editor, () => canceller.cancel(scheduleId, edited.updatedAt));
    await assert.rejects(editor.edit({ ...original, expectedUpdatedAt: edited.updatedAt }), ScheduleConflictError);
    const cancelled = await editor.get(scheduleId);
    assert.ok(cancelled && cancelled.status === 'cancelled' && cancelled.request === 'revised');
    await assert.rejects(canceller.cancel(scheduleId, cancelled.updatedAt), ScheduleConflictError);
    assert.deepEqual(published.map(event => event.eventType), ['created', 'edited', 'cancelled']);
    assert.deepEqual(await editor.events(), published);
  }));

  test(`${backend}: a due claim and versioned cancellation only publish the winner`, () => withServices(async (open) => {
    const [poller, canceller] = [await open(), await open()];
    const published: ScheduleEvent[] = [];
    for (const service of [poller, canceller]) service.subscribe(({ event }) => published.push(event));
    const input = { petId: 'worker', channelId: 'ops', request: 'report', runAt: past() };
    const first = await canceller.create(input);
    beforeNextWrite(poller, () => canceller.cancel(first.scheduleId, first.updatedAt));
    assert.equal(await poller.claimDue(), null);
    assert.equal((await poller.get(first.scheduleId))?.status, 'cancelled');

    const second = await canceller.create(input);
    beforeNextWrite(canceller, () => poller.claimDue());
    await assert.rejects(canceller.cancel(second.scheduleId, second.updatedAt), ScheduleConflictError);
    const claimed = await canceller.get(second.scheduleId);
    assert.ok(claimed && claimed.status === 'dispatching');
    await assert.rejects(canceller.cancel(second.scheduleId, claimed.updatedAt), ScheduleConflictError);
    assert.deepEqual(published.map(event => [event.scheduleId, event.eventType]), [
      [first.scheduleId, 'created'], [first.scheduleId, 'cancelled'],
      [second.scheduleId, 'created'], [second.scheduleId, 'claimed'],
    ]);
    assert.deepEqual(await poller.events(), published);
  }));

  test(`${backend}: the store checks both the cutoff and the version when claiming`, () => withServices(async (open) => {
    const service = await open();
    const original = await service.create({ petId: 'worker', channelId: 'ops', request: 'report', runAt: '2035-07-31T01:00:00Z' });
    const edited = await service.edit({ ...original, expectedUpdatedAt: original.updatedAt, runAt: '2035-08-01T01:00:00Z' });
    const claim = {
      from: 'scheduled', status: 'dispatching', expectedUpdatedAt: edited.updatedAt,
      dueBy: edited.runAt, updatedAt: edited.runAt,
    } as const;
    assert.equal(await service.store.transition(edited.scheduleId, { ...claim, dueBy: original.runAt }), false);
    assert.equal(await service.store.transition(edited.scheduleId, { ...claim, expectedUpdatedAt: original.updatedAt }), false);
    assert.deepEqual(await service.get(edited.scheduleId), edited);
    assert.equal(await service.store.transition(edited.scheduleId, claim), true);
  }));

  test(`${backend}: an edit fences a pending claim and a claim fences later edits`, () => withServices(async (open) => {
    const [poller, editor] = [await open(), await open()];
    const original = await editor.create({ petId: 'worker', channelId: 'ops', request: 'report', runAt: past() });
    const now = new Date(original.runAt);
    const later = new Date(now.getTime() + 60_000);
    // Commit the edit between selecting the due row and attempting to claim it.
    const list = poller.store.listSchedules.bind(poller.store);
    poller.store.listSchedules = async filter => {
      const selected = await list(filter);
      poller.store.listSchedules = list;
      assert.deepEqual(selected, [original]);
      await editor.edit({
        scheduleId: original.scheduleId, expectedUpdatedAt: original.updatedAt,
        petId: 'reviewer', channelId: 'reviews', request: 'check', runAt: later.toISOString(),
      });
      now.setTime(later.getTime()); // A caller mutating its Date must not advance this poll's cutoff.
      return selected;
    };
    assert.equal(await poller.claimDue(now), null);
    assert.equal(await poller.claimDue(new Date(later.getTime() - 1)), null);
    const edited = await editor.get(original.scheduleId);
    assert.ok(edited);
    const draft = Object.freeze({ ...original, expectedUpdatedAt: edited.updatedAt });
    const claimed = await poller.claimDue(later);
    assert.ok(claimed);
    assert.equal(claimed.scheduleId, original.scheduleId);
    assert.deepEqual([claimed.petId, claimed.channelId, claimed.request], ['reviewer', 'reviews', 'check']);
    assert.equal(await editor.claimDue(later), null);
    await assert.rejects(editor.edit(draft), ScheduleConflictError);
    await assert.rejects(editor.edit({ ...original, expectedUpdatedAt: claimed.updatedAt }), ScheduleConflictError);
    assert.deepEqual((await editor.snapshot()).schedules, [claimed]);
    assert.deepEqual((await editor.events()).map(event => event.eventType), ['created', 'edited', 'claimed']);
  }));

  test(`${backend}: management migration preserves existing schedules, recovery evidence and history`, async (t) => {
    const storage = createStudioStorage(config());
    t.after(() => storage.close());
    const migrations = schedulerMigrations(storage.dialect);
    const db = await storage.open('scheduler', { '0001_schedules': migrations['0001_schedules']! });
    const now = past();
    await sql`insert into schedules (schedule_id, pet_id, channel_id, request, run_at, status, note, created_at, updated_at)
      values ('old', 'pet', 'ops', 'report', ${now}, 'failed', 'dispatch outcome unknown after restart', ${now}, ${now}),
             ('pending', 'pet', 'ops', 'check', ${now}, 'scheduled', null, ${now}, ${now})`.execute(db);
    await sql`insert into schedule_events (schedule_id, event_type, status, occurred_at)
      values ('old', 'recovered', 'failed', ${now})`.execute(db);
    const service = new SchedulerService(new KyselyScheduleStore(await storage.open<SchedulerDatabase>('scheduler', migrations)));
    assert.equal((await service.get('old'))?.outcomeUnknown, true);
    assert.equal((await service.snapshot()).lastEventSequence, 1);
    assert.equal((await service.claimDue())?.scheduleId, 'pending');
    const failed = await service.fail('pending', 'admission rejected');
    assert.equal(failed.outcomeUnknown, false);
    assert.deepEqual((await service.events()).map(event => event.sequence), [1, 2, 3]);
  });

  test(`${backend}: a schedule left dispatching by a stopped Studio is recovered as failed, not run again`, () => withServices(async (open) => {
    const first = await open();
    const schedule = await first.create({ petId: 'worker', channelId: 'ops', request: 'one shot', runAt: past() });
    await first.claimDue();

    const second = await open();
    const seen: string[] = [];
    second.subscribe(({ schedule: item, event }) => seen.push(`${event.eventType}:${item.status}`));
    await second.recoverInterrupted();
    const recovered = await second.get(schedule.scheduleId);
    assert.equal(recovered?.outcomeUnknown, true);
    assert.deepEqual([recovered?.status, recovered?.note], ['failed', 'dispatch outcome unknown after restart']);
    assert.equal(await second.claimDue(), null);
    assert.deepEqual(seen, ['recovered:failed']);
    assert.deepEqual((await second.events()).map(({ eventType }) => eventType), ['created', 'claimed', 'recovered']);
  }));
}
