import assert from 'node:assert/strict';
import test from 'node:test';
import type { StudioEventSubscriptionFilter } from '../studioContract';
import type { PetDispatchLifecycleEvent } from '../dispatch/contracts';
import { attachPetHead } from './petHead';

const pet = {
  petId: 'analyst', channelId: 'research', definitionId: 'worker', name: 'Analyst', createdAt: '2026-11-20T00:00:00Z',
};

const dependencies = {
  pet,
  channel: {
    readContext: async () => { throw new Error('unexpected context read'); },
    reply: async () => { throw new Error('unexpected reply'); },
    dispatch: async () => { throw new Error('unexpected dispatch'); },
  },
  onDispatchLifecycle: () => () => {},
  readExecution: () => { throw new Error('activation must not read the runtime queue'); },
  resolveModel: () => { throw new Error('activation must not build the model'); },
};

test('a failed Timeline subscription does not attach dispatch observation', () => {
  const failure = new Error('Timeline attachment failed');
  const attached = new Set<string>();
  const filters: StudioEventSubscriptionFilter[] = [];
  const signal = new AbortController().signal;
  assert.throws(() => attachPetHead({
    ...dependencies,
    onDispatchLifecycle: () => assert.fail('dispatch must not attach after Timeline failure'),
    subscribe: (_handler, filter) => {
      assert.ok(filter);
      filters.push(filter);
      if (filter.source === 'channel') throw failure;
      attached.add(filter.topic);
      return () => { attached.delete(filter.topic); };
    },
  }, signal), failure);
  assert.deepEqual(filters, [{ source: 'channel', topic: pet.channelId }]);
  assert.equal(attached.size, 0, 'nothing remains attached even before PetInstance aborts on activation failure');
});

test('Head attachment uses the given activation signal and releases both subscriptions', () => {
  const controller = new AbortController();
  const released: string[] = [];
  const close = attachPetHead({
    ...dependencies,
    onDispatchLifecycle: () => () => { released.push('dispatch'); },
    subscribe: (_handler, filter) => () => {
      assert.equal(controller.signal.aborted, true);
      released.push(filter!.source);
    },
  }, controller.signal);
  controller.abort();
  close();
  assert.deepEqual(released, ['dispatch', 'channel']);
  assert.throws(() => attachPetHead({
    ...dependencies,
    subscribe: () => assert.fail('an already-aborted activation cannot subscribe'),
  }, controller.signal), { name: 'AbortError' });
});

test('Head passively reports only its scoped human review and preserves the original message after a resume', () => {
  const controller = new AbortController();
  const replies: unknown[] = [];
  let dispatch!: (event: PetDispatchLifecycleEvent) => void;
  const close = attachPetHead({
    ...dependencies,
    subscribe: () => () => {},
    onDispatchLifecycle: listener => { dispatch = listener; return () => {}; },
    channel: { ...dependencies.channel, reply: async (channel, id, source, _body, _signal, options) => {
      replies.push([channel, id, source, options?.pendingReview]);
    } },
  }, controller.signal);
  const waiting: PetDispatchLifecycleEvent = {
    state: 'waiting', dispatchId: 'first', request: 'not public', sessionId: 'analyst:session',
    scope: { namespace: 'channel', id: 'research' }, origin: { namespace: 'channel', id: 'original' },
    pendingInterrupt: { interruptId: 'one', payload: { kind: 'human_review', interactions: [] } },
  };
  dispatch({ ...waiting, scope: { namespace: 'channel', id: 'other' } });
  dispatch({ ...waiting, pendingInterrupt: undefined });
  dispatch(waiting);
  dispatch({ ...waiting, origin: undefined, sourceMessageId: 'original', resumesDispatchId: 'first',
    pendingInterrupt: { ...waiting.pendingInterrupt!, interruptId: 'two' } });
  controller.abort();
  dispatch(waiting);
  close();
  assert.deepEqual(replies, [
    ['research', 'analyst', 'original', { sessionId: 'analyst:session', interruptId: 'one' }],
    ['research', 'analyst', 'original', { sessionId: 'analyst:session', interruptId: 'two' }],
  ]);
});
