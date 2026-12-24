import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AutomationDialog } from '../src/automations/AutomationDialog';
import { appendDispatchRecord, dispatchRecordFromEvent, markObservationLost, type DispatchRecord } from '../src/dispatchActivity';
import { AutomationError, loadSnapshot, request } from '../src/automations/api';
import { messageFact, receiptEvidence, type MessageFact } from '../src/automations/evidence';
import {
  deliveryAction, editableRule, eligiblePets, inChannel, initialPet, scheduleTime, unknownOutcome,
  type Delivery, type Rule, type Snapshot,
} from '../src/automations/model';

const occurredAt = '2031-02-01T01:00:00.000Z';
const delivery: Delivery = {
  deliveryId: 'one', triggerId: 'wake', channelId: 'x', targetPetId: 'a', idempotencyKey: 'event',
  request: 'Check', status: 'accepted', occurredAt, updatedAt: occurredAt,
  receipt: { invocationId: 'root', sessionId: 'session' },
};
const rule: Rule = {
  managed: true, triggerId: 'wake', revision: 7, channelId: 'x', enabled: false,
  source: { kind: 'studio_event', eventSource: 'channel', type: 'channel.message.created' },
  target: { kind: 'pet', petId: 'a' }, request: { template: '{{payload}}' },
};

test('confirmed failures and accepted deliveries have distinct actions, ambiguous outcomes have none', () => {
  const failed = { ...delivery, receipt: undefined, status: 'failed' as const };
  assert.equal(deliveryAction(failed), 'retry');
  assert.equal(deliveryAction(delivery), 'redeliver');
  assert.equal(deliveryAction({ ...failed, status: 'dispatching' }), undefined);
  assert.equal(deliveryAction({ ...failed, receipt: delivery.receipt }), undefined);
  for (const marker of [{ outcomeUnknown: true }, { note: 'dispatch outcome unknown after restart' }]) {
    assert.ok(unknownOutcome(marker));
    assert.equal(deliveryAction({ ...failed, ...marker }), undefined);
    assert.equal(deliveryAction({ ...delivery, ...marker }), undefined);
  }
});

test('only a revisioned, literal, Channel-local rule seeds an edit', () => {
  assert.deepEqual(editableRule(rule), {
    channelId: 'x', triggerId: 'wake', expectedRevision: 7, source: 'channel.message.created',
    request: '{{payload}}', petId: 'a', enabled: false,
  });
  for (const change of [{ managed: false }, { revision: undefined }, { target: { kind: 'event_payload', path: 'payload.target' } as const },
    { source: { ...rule.source, eventSource: 'scheduler' } }, { request: { template: 'text', context: ['payload'] } }]) {
    assert.equal(editableRule({ ...rule, ...change }), undefined);
  }
});

test('local time conversion rejects spring gaps, autumn folds, invalid dates and elapsed times', () => {
  const zone = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    assert.equal(scheduleTime('2030-03-10T01:35', 0).runAt, '2030-03-10T06:35:00.000Z');
    assert.equal(scheduleTime('2030-03-10T03:35', 0).runAt, '2030-03-10T07:35:00.000Z');
    for (const value of ['2030-03-10T02:35', '2030-11-03T01:40', '2030-02-30T11:00', 'invalid']) {
      assert.equal(scheduleTime(value, 0).runAt, undefined);
      assert.ok(scheduleTime(value, 0).error);
    }
    assert.ok(scheduleTime('2030-03-10T01:35', Date.parse(occurredAt)).error);
    const laterFold = '2030-11-03T06:40:12.345Z';
    assert.equal(scheduleTime('2030-11-03T01:40', 0, laterFold).runAt, laterFold);
    assert.ok(scheduleTime('2030-11-03T01:40', Date.parse(laterFold), laterFold).error);
    process.env.TZ = 'Australia/Lord_Howe';
    assert.ok(scheduleTime('2030-04-07T01:45', 0).error);
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test('immutable owner IDs determine candidates and historical scope, even with identical names', () => {
  const data: Snapshot = {
    channels: ['x', 'y'].map(channelId => ({ channelId, title: 'Shared', createdAt: occurredAt, updatedAt: occurredAt, createdBy: { kind: 'human', id: 'local' } })),
    pets: [
      { petId: 'a', name: 'Agent', channelId: 'x' }, { petId: 'b', name: 'Agent', channelId: 'y' },
      { petId: 'c', name: 'Agent', channelId: 'x', closedAt: occurredAt }, { petId: 'd', name: 'Agent', channelId: 'deleted' },
    ],
    schedules: [], schedulerEvents: [], triggers: [rule], deliveries: [delivery, { ...delivery, channelId: undefined, deliveryId: 'old' }],
    triggerEvents: ['one', 'old'].map((deliveryId, sequence) => ({ sequence, eventType: 'accepted', occurredAt, triggerId: 'wake', deliveryId })),
    supportsEditing: true, supportsRuleEditing: true,
  };
  assert.deepEqual(eligiblePets(data, 'deleted'), []);
  assert.equal(initialPet(data, { channelId: 'x', petId: 'b' }), '');
  assert.equal(initialPet(data, { channelId: 'x' }), 'a');
  data.pets.push({ petId: 'e', name: 'Agent', channelId: 'x' });
  assert.equal(initialPet(data, { channelId: 'x' }), '');
  assert.equal(initialPet(data, { channelId: 'x', petId: 'e' }), 'e');
  const scoped = inChannel(data, 'x');
  assert.deepEqual(scoped.deliveries, [delivery]);
  assert.deepEqual(scoped.triggerEvents, [data.triggerEvents[0]]);
  assert.equal(inChannel(data, '').deliveries.length, 2);
});

test('join resumed executions and independent write results by receipt, author, Channel and externalRef', () => {
  let dispatches: DispatchRecord[] = [];
  const messages: MessageFact[] = [];
  const observe = (source: string, type: string, payload: object) => {
    const event = { source, type, occurredAt, payload };
    const record = dispatchRecordFromEvent(event);
    const fact = messageFact(event);
    if (record) dispatches = appendDispatchRecord(dispatches, record);
    if (fact) messages.push(fact);
  };
  const evidence = () => receiptEvidence(delivery, { dispatches, messages });
  const common = { sessionId: 'session', request: 'Check', scope: { namespace: 'channel', id: 'x' }, petId: 'a' };
  const root = { ...common, invocationId: 'root' };
  const run = { ...common, invocationId: 'next', resumesInvocationId: 'middle' };
  observe('studio', 'dispatch.accepted', root);
  assert.equal(evidence().run, undefined);
  observe('resident-pet', 'dispatch.waiting', root);
  observe('resident-pet', 'dispatch.waiting', { ...common, invocationId: 'middle', resumesInvocationId: 'root' });
  observe('resident-pet', 'dispatch.running', run);
  assert.equal(evidence().lastId, 'next');
  dispatches = markObservationLost(dispatches);
  assert.ok(evidence().run?.observationLost);
  const saved = { channelId: 'x', externalRef: 'answer', messageId: 'post', author: { kind: 'pet', id: 'a' } };
  observe('channel', 'channel.message.created', { ...saved, channelId: 'y' });
  observe('channel', 'channel.message.created', { ...saved, author: { kind: 'human', id: 'a' } });
  observe('channel', 'channel.message.created', { ...saved, author: { kind: 'pet', id: 'b' } });
  observe('resident-pet', 'dispatch.message', { ...run, message: { messageId: 'answer', text: 'private body' } });
  assert.deepEqual(evidence().writes[0].results, []);
  assert.equal(JSON.stringify(messages).includes('private body'), false);
  observe('channel', 'channel.message.created', saved);
  observe('channel', 'channel.message_failed', { channelId: 'x', petId: 'a', sessionId: 'session', externalRef: 'reply', error: 'write refused' });
  observe('resident-pet', 'dispatch.message', { ...run, message: { messageId: 'reply' } });
  observe('resident-pet', 'dispatch.completed', run);
  observe('resident-pet', 'dispatch.failed', { ...run, sessionId: 'other', invocationId: 'foreign', resumesInvocationId: 'next' });
  assert.equal(evidence().run?.state, 'completed');
  assert.deepEqual(evidence().writes.flatMap(item => item.results.map(write => write.kind)), ['saved', 'failed']);
  assert.equal(receiptEvidence({ ...delivery, receipt: undefined }, { dispatches, messages }).writes.length, 0);
});

test('per-Plugin history follows each snapshot cursor and unavailable APIs fail closed', async t => {
  const paths: string[] = [];
  const connection = { url: 'https://fixture.invalid', headers: { Authorization: 'Bearer fake' } };
  const signal = new AbortController().signal;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = url.slice(connection.url.length);
    paths.push(path);
    assert.equal(init.signal, signal);
    assert.deepEqual(init.headers, connection.headers);
    if (path === '/scheduler') return Response.json({ schedules: [], lastEventSequence: 855, supportsEditing: true });
    if (path === '/triggers') return Response.json({ triggers: [], deliveries: [], lastEventSequence: 19 });
    if (path === '/scheduler/events?after=655&limit=200') return Response.json({ events: [{ sequence: 855 }] });
    if (path === '/triggers/events?after=0&limit=200') return Response.json({}, { status: 403 });
    return Response.json({}, { status: 401 });
  });
  const data = await loadSnapshot(connection, signal);
  assert.equal(data.supportsEditing, true);
  assert.equal(data.supportsRuleEditing, false);
  assert.deepEqual(data.schedulerEvents, [{ sequence: 855 }]);
  assert.match(data.triggerHistoryError!, /403/);
  assert.match(data.directoryError!, /401/);
  assert.ok(paths.indexOf('/scheduler') < paths.indexOf('/scheduler/events?after=655&limit=200'));
  assert.equal(paths.some(path => path.includes('/members')), false);
  await assert.rejects(request(connection, '/other', signal), (reason: unknown) => reason instanceof AutomationError && reason.status === 401);
});

function renderDelivery(row: Delivery, dispatches: DispatchRecord[] = []) {
  const data: Snapshot = {
    channels: [{ channelId: 'x', title: 'Planning', createdAt: occurredAt, updatedAt: occurredAt, createdBy: { kind: 'human', id: 'local' } }],
    pets: [{ petId: 'a', channelId: 'x', name: 'Agent' }],
    triggers: [{ ...rule, enabled: true }], deliveries: [row], schedules: [],
    schedulerEvents: [], triggerEvents: [], supportsRuleEditing: true, supportsEditing: true,
  };
  return renderToStaticMarkup(<AutomationDialog connection={{ url: '', headers: {} }} data={data}
    observations={{ messages: [], dispatches }} panel={{ kind: 'delivery', id: row.deliveryId }}
    scope={{ channelId: '' }} connected blocked={false}
    onClose={() => {}} onOpen={() => {}} onSaved={() => {}} reload={() => {}} />);
}

test('receipt distinguishes a confirmed human review from ordinary waiting', () => {
  const wait = (pendingInterrupt?: unknown) => {
    const record = dispatchRecordFromEvent({ source: 'resident-pet', type: 'dispatch.waiting', occurredAt,
      payload: { invocationId: 'root', sessionId: 'session', petId: 'a', scope: { namespace: 'channel', id: 'x' },
        request: 'Check', pendingInterrupt } });
    assert.ok(record);
    return record;
  };
  const review = wait({ interruptId: 'private-id', payload: { kind: 'human_review', interactions: [{
    interactionId: 'one', schemaVersion: 2, view: { kind: 'markdown', title: 'Confirm', body: 'Private details' },
    options: [{ id: 'approve', label: 'Approve', batchSubmission: 'defer' }],
  }] } });
  assert.doesNotMatch(JSON.stringify(review), /private-id|Private details/);
  assert.match(renderDelivery(delivery, [review]), /<dd>Awaiting review<\/dd>/);
  assert.match(renderDelivery(delivery, markObservationLost([review])), /Unknown · last seen Awaiting review/);
  for (const ordinary of [wait(), wait({ interruptId: 'bad', payload: { kind: 'human_review', interactions: [] } })]) {
    const updated = appendDispatchRecord([review], ordinary);
    assert.match(renderDelivery(delivery, [...updated, { ...review, invocationId: 'other' }]), /<dd>waiting<\/dd>/);
  }
});

test('delivery details withhold unsafe actions and require a separate confirmation before sending', () => {
  const accepted = renderDelivery(delivery);
  assert.match(accepted, /Redeliver/);
  assert.doesNotMatch(accepted, /Confirm redelivery|invocation ended/);
  assert.match(accepted, /root/);
  assert.match(accepted, /session/);
  const failed: Delivery = { ...delivery, status: 'failed', receipt: undefined };
  assert.match(renderDelivery(failed), /Retry/);
  for (const row of [{ ...delivery, targetPetId: 'other' }, { ...failed, channelId: undefined },
    { ...delivery, outcomeUnknown: true }, { ...failed, note: 'dispatch outcome unknown after restart' }]) {
    assert.doesNotMatch(renderDelivery(row), /Retry|Redeliver/);
  }
});
