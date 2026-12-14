import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ResidentPetCoordinator, type GateState } from '../residentPetHost';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(message);
}

test('Coordinator keeps the active operation non-preemptive and holds work behind conversation', async () => {
  let settledState: GateState = 'open';
  const coordinator = new ResidentPetCoordinator({
    readSettledState: () => settledState,
  });
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const events: string[] = [];

  coordinator.submitWork(async () => {
    events.push('work-1:start');
    firstStarted.resolve();
    await releaseFirst.promise;
    events.push('work-1:end');
  });
  await firstStarted.promise;

  coordinator.submitWork(async () => {
    events.push('work-2');
  });
  // Conversation no longer queues: it waits out the active work, then
  // holds the gate itself.
  const firstConversation = coordinator.holdForConversation(async () => {
    events.push('conversation-1');
  });
  const secondConversation = coordinator.holdForConversation(async () => {
    events.push('conversation-2');
  });

  // Conversations claim their hold synchronously, so both already count as
  // holding the gate even though the active work has not released it.
  assert.deepEqual(coordinator.getQueueSnapshot(), {
    state: 'busy',
    activeOperation: 'work',
    queuedConversations: 2,
    queuedWork: 1,
  });
  assert.deepEqual(events, ['work-1:start']);
  releaseFirst.resolve();
  await Promise.all([
    firstConversation,
    secondConversation,
  ]);
  await waitFor(() => events.includes('work-2'), 'work did not run after conversation');
  // The queued work runs only after both conversations release the gate.
  assert.equal(events[0], 'work-1:start');
  assert.equal(events[1], 'work-1:end');
  assert.equal(events.at(-1), 'work-2');
  assert.deepEqual(
    [...events.slice(2, -1)].sort(),
    ['conversation-1', 'conversation-2'],
  );
});

test('exact interruption checks the running request and waits for its outcome across a gate refresh', async () => {
  const coordinator = new ResidentPetCoordinator({ readSettledState: () => 'open' });
  const finish = deferred();
  let interrupted = 0;
  const { completion } = await coordinator.submitReviewAnswer(async admit => {
    await coordinator.runRequest('session', 'answer', () => { interrupted++; return true; }, async () => {
      admit();
      await finish.promise;
      return { outcome: 'completed', reply: 'already finished', pendingInterrupt: null };
    });
  });
  const remove = { id: 'remove' }, keep = { id: 'keep' };
  const ran: object[] = [];
  for (const token of [remove, keep]) coordinator.submitWork(async () => { ran.push(token); }, undefined, { token });
  assert.equal(await coordinator.stopRequest('other', 'answer', [remove]), undefined);
  assert.equal(await coordinator.stopRequest('session', 'stale', [remove]), undefined);
  assert.equal(interrupted, 0);
  assert.deepEqual(coordinator.getQueueSnapshot().entries, [remove, keep]);

  let returned = false;
  const stopping = coordinator.stopRequest('session', 'answer', [remove]).finally(() => { returned = true; });
  assert.equal(interrupted, 1);
  await coordinator.refreshState();
  assert.equal(returned, false);
  assert.deepEqual(coordinator.getQueueSnapshot().entries, [keep]);
  finish.resolve();
  await completion;
  assert.equal(await stopping, 'completed', 'a cancellation receipt cannot override the actual outcome');
  await coordinator.close();
  assert.deepEqual(ran, [keep]);
});

test('state listeners cannot reenter admission while an operation is becoming active', async () => {
  let settledState: GateState = 'open';
  const coordinator = new ResidentPetCoordinator({
    readSettledState: () => settledState,
  });
  const workStarted = deferred();
  const releaseWork = deferred();
  const events: string[] = [];
  let queuedFromListener: Promise<void> | undefined;
  coordinator.onStateChange((state) => {
    if (state !== 'busy' || queuedFromListener) return;
    queuedFromListener = coordinator.holdForConversation(async () => {
      events.push('conversation');
    });
  });

  coordinator.submitWork(async () => {
    events.push('work:start');
    workStarted.resolve();
    await releaseWork.promise;
    events.push('work:end');
  });
  await workStarted.promise;
  assert.deepEqual(events, ['work:start']);

  releaseWork.resolve();
  await queuedFromListener;
  assert.deepEqual(events, ['work:start', 'work:end', 'conversation']);
});

test('waiting state holds work while conversation can reopen the gate', async () => {
  let settledState: GateState = 'waiting';
  const states: GateState[] = [];
  const events: string[] = [];
  const coordinator = new ResidentPetCoordinator({
    initialState: 'waiting',
    readSettledState: () => settledState,
  });
  coordinator.onStateChange((state) => states.push(state));

  coordinator.submitWork(async () => {
    events.push('work');
  });
  await Promise.resolve();
  assert.equal(events.length, 0);

  await coordinator.holdForConversation(async () => {
    events.push('conversation');
    settledState = 'open';
  });
  await waitFor(() => events.includes('work') && coordinator.getState() === 'open', 'work did not settle');
  assert.deepEqual(events, ['conversation', 'work']);
  assert.deepEqual(states, ['busy', 'open', 'busy', 'open']);
});

test('submission refreshes a stale waiting state before holding work', async () => {
  const coordinator = new ResidentPetCoordinator({
    initialState: 'waiting',
    readSettledState: () => 'open',
  });
  const worked = deferred();

  coordinator.submitWork(async () => {
    worked.resolve();
  });

  await worked.promise;
  await waitFor(
    () => coordinator.getQueueSnapshot().state === 'open'
      && coordinator.getQueueSnapshot().queuedWork === 0,
    'submitted work did not refresh the stale waiting gate',
  );
});

test('queued work reads the active conversation thread only when it starts', async () => {
  let activeThread = 'thread-old';
  const coordinator = new ResidentPetCoordinator({ readSettledState: () => 'open' });
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const observedThreads: string[] = [];
  coordinator.submitWork(async () => {
    observedThreads.push(activeThread);
    firstStarted.resolve();
    await releaseFirst.promise;
  });
  await firstStarted.promise;
  coordinator.submitWork(async () => {
    observedThreads.push(activeThread);
  });
  const switchConversation = coordinator.holdForConversation(async () => {
    activeThread = 'thread-new';
  });

  releaseFirst.resolve();
  await switchConversation;
  await waitFor(() => observedThreads.length === 2, 'queued work did not start');

  assert.deepEqual(observedThreads, ['thread-old', 'thread-new']);
});

test('Coordinator close cancels queued work and waits for the active operation', async () => {
  let settledState: GateState = 'open';
  const coordinator = new ResidentPetCoordinator({
    readSettledState: () => settledState,
  });
  const activeStarted = deferred();
  const releaseActive = deferred();
  coordinator.submitWork(async () => {
    activeStarted.resolve();
    await releaseActive.promise;
  });
  await activeStarted.promise;
  let queuedRan = false;
  coordinator.submitWork(async () => { queuedRan = true; });
  const closed = coordinator.close();

  assert.equal(coordinator.getQueueSnapshot().queuedWork, 0);
  let closeSettled = false;
  void closed.then(() => {
    closeSettled = true;
  });
  await Promise.resolve();
  assert.equal(closeSettled, false);

  releaseActive.resolve();
  await closed;
  assert.equal(queuedRan, false);
  assert.equal(closeSettled, true);
  await assert.rejects(
    coordinator.holdForConversation(async () => undefined),
    /cancelled/i,
  );
});

test('targeted waiting work does not strand work on an open active session', async () => {
  const coordinator = new ResidentPetCoordinator({ readSettledState: () => 'open' });
  let targetReady = false;
  const events: string[] = [];
  coordinator.submitWork(async () => { events.push('target'); }, async () => targetReady);
  await waitFor(() => coordinator.getState() === 'waiting', 'target was not reported waiting');
  coordinator.submitWork(async () => { events.push('legacy'); });
  await waitFor(() => events.includes('legacy'), 'unscoped work did not run');
  assert.deepEqual(events, ['legacy']);
  targetReady = true;
  await coordinator.refreshState();
  await waitFor(() => events.includes('target'), 'targeted work did not run');
  assert.deepEqual(events, ['legacy', 'target']);
  await coordinator.close();
});

test('atomic replacement during readiness invalidates the scan and preserves unrelated work', async () => {
  const coordinator = new ResidentPetCoordinator({ readSettledState: () => 'open' });
  const reading = deferred(), release = deferred();
  const first = { id: 'first' }, second = { id: 'second' }, keep = { id: 'keep' }, next = { id: 'next' };
  const events: string[] = [];
  const replacement = { token: next, run: async () => { events.push(next.id); }, ready: async () => true };
  try {
    coordinator.submitWork(async () => { events.push(first.id); }, async () => {
      reading.resolve();
      await release.promise;
      return true;
    }, { token: first, onSuperseded: () => events.push('removed first') });
    coordinator.submitWork(async () => { events.push(second.id); }, async () => {
      events.push('read second');
      return true;
    }, { token: second, onSuperseded: () => events.push('removed second') });
    coordinator.submitWork(async () => { events.push(keep.id); }, undefined, { token: keep });
    await reading.promise;
    const snapshots: object[][] = [];
    const unsubscribe = coordinator.onQueueChange(snapshot => snapshots.push(snapshot.entries ?? []));
    assert.throws(() => coordinator.replacePending(replacement, [first, {}]), /Pending work changed/);
    assert.deepEqual(coordinator.getQueueSnapshot().entries, [first, second, keep]);
    coordinator.replacePending(replacement, [first, second]);
    unsubscribe();
    assert.deepEqual(snapshots, [[keep, next]]);
    assert.deepEqual(events, ['removed first', 'removed second']);
    release.resolve();
    await waitFor(() => events.includes(next.id), 'replacement did not run');
    assert.deepEqual(events, ['removed first', 'removed second', 'keep', 'next']);
  } finally { release.resolve(); await coordinator.close(); }
});

test('a failed readiness read keeps targeted work queued and blocks the gate until the next scan', async () => {
  const errors: unknown[] = [];
  const coordinator = new ResidentPetCoordinator({ readSettledState: () => 'open', logError: (_message, error) => errors.push(error) });
  let fail = true;
  const ran: string[] = [];
  coordinator.submitWork(async () => { ran.push('target'); }, async () => {
    if (fail) throw new Error('checkpoint unavailable');
    return true;
  });
  try {
    await waitFor(() => coordinator.getState() === 'blocked', 'a failed readiness read did not block the gate');
    assert.equal(coordinator.getQueueSnapshot().queuedWork, 1);
    assert.equal(ran.length, 0);
    assert.match(String(errors[0]), /checkpoint unavailable/);
    fail = false;
    await coordinator.refreshState();
    await waitFor(() => ran.includes('target'), 'targeted work did not run');
    assert.deepEqual(ran, ['target']);
  } finally { await coordinator.close(); }
});

test('a failed settled-state read during a target scan keeps legacy work queued', async () => {
  let fail = false;
  const coordinator = new ResidentPetCoordinator({
    readSettledState: () => { if (fail) throw new Error('state unavailable'); return 'open'; },
    logError: () => undefined,
  });
  const ran: string[] = [];
  coordinator.submitWork(async () => { ran.push('target'); }, async () => false);
  try {
    await waitFor(() => coordinator.getState() === 'waiting', 'target was not reported waiting');
    fail = true;
    coordinator.submitWork(async () => { ran.push('legacy'); });
    await waitFor(() => coordinator.getState() === 'blocked', 'a failed settled-state read did not block the gate');
    assert.equal(coordinator.getQueueSnapshot().queuedWork, 2);
    fail = false;
    await coordinator.refreshState();
    await waitFor(() => ran.includes('legacy'), 'unscoped work did not run');
    assert.deepEqual(ran, ['legacy']);
  } finally { await coordinator.close(); }
});

for (const wakeup of ['enqueue', 'refresh'] as const) {
  test(`target scan retains a ${wakeup} wakeup before releasing its active slot`, async () => {
    const coordinator = new ResidentPetCoordinator({ readSettledState: () => 'open' });
    const checked = deferred();
    const release = deferred();
    const calls: string[] = [];
    let ready = false;
    let checks = 0;
    let triggered = false;
    coordinator.onStateChange(state => {
      if (state !== 'waiting' || triggered) return;
      triggered = true;
      // The scan has exhausted its candidates but still owns `active`.
      if (wakeup === 'enqueue') {
        coordinator.submitWork(async () => { calls.push('new'); }, async () => true);
      } else {
        ready = true;
        void coordinator.refreshState();
      }
    });
    coordinator.submitWork(async () => { calls.push('waiting'); }, async () => {
      checks++; checked.resolve(); await release.promise; return ready;
    });
    try {
      await checked.promise;
      release.resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(calls, [wakeup === 'enqueue' ? 'new' : 'waiting']);
      const settledChecks = checks;
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(checks, settledChecks, 'an unchanged all-waiting queue must not spin');
    } finally { release.resolve(); await coordinator.close(); }
  });
}
