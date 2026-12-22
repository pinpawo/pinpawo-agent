import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { createServer as createVite } from 'vite';

// Frontend only. All APIs, including the authenticated Studio event stream, are synthetic.
const app = fileURLToPath(new URL('..', import.meta.url));
const screenshots = process.env.SCHEDULER_SCREENSHOTS ?? '/tmp/studio-console-automations';
const date = '2030-01-01T12:00:00.000Z';
const channels = ['Planning', 'Research', 'Archive'].map((title, i) => ({
  channelId: ['x', 'y', 'z'][i], title, createdBy: { kind: 'human', id: 'local' }, createdAt: date, updatedAt: date,
}));
let pets = [{ petId: 'a', channelId: 'x', name: 'Scout' }, { petId: 'b', channelId: 'y', name: 'Scout' }];
const schedules = [
  { scheduleId: 'weekly', channelId: 'x', petId: 'a', request: 'Prepare the release brief', runAt: '2035-03-22T14:00:00.000Z',
    status: 'scheduled', createdAt: date, updatedAt: date },
  { scheduleId: 'outside', channelId: 'y', petId: 'b', request: 'Separate Channel', runAt: date, status: 'dispatched', createdAt: date, updatedAt: date },
];
const triggers = [
  { triggerId: 'pull-requests', channelId: 'x', source: { kind: 'github', event: 'pull_request', action: 'opened' },
    target: { kind: 'event_payload', path: 'payload.pet', allowedPetIds: ['a'] },
    request: { template: 'Review {{payload.title}}', context: ['payload.url'] } },
  { triggerId: 'release-hook', channelId: 'x', source: { kind: 'http' }, target: { kind: 'pet', petId: 'a' }, request: 'Check the release notes' },
];
const delivery = {
  deliveryId: 'original', triggerId: 'release-hook', idempotencyKey: 'release-17', status: 'accepted',
  channelId: 'x', targetPetId: 'a', request: 'Check the release notes', occurredAt: date, updatedAt: date,
  receipt: { invocationId: 'root', sessionId: 's1' },
};
const failed = { ...delivery, deliveryId: 'failed', idempotencyKey: 'release-16', status: 'failed', receipt: undefined };
const deliveries = [
  delivery, failed,
  { ...failed, deliveryId: 'unknown', idempotencyKey: 'release-15', note: 'dispatch outcome unknown after restart' },
  { ...failed, deliveryId: 'unscoped', channelId: undefined, idempotencyKey: 'no-channel' },
];
const posts = [];
const reads = [];
const streams = new Set();
let oldServer = false;
let rejectNext = 0;
let holdNext;
let lostResponse = true;
const creations = new Map();

function emit(source, type, payload) {
  for (const stream of streams) stream.write('data: ' + JSON.stringify({ source, type, payload, occurredAt: date }) + '\n\n');
}
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fixture.invalid');
  const path = url.pathname;
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
  const send = (status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  const client = req.headers.authorization === 'Bearer client-fixture';
  if (req.headers.authorization !== 'Bearer studio-fixture' && !client) return send(401, {});
  if (path === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(': fixture\n\n');
    streams.add(res);
    res.on('close', () => streams.delete(res));
    return;
  }
  if (req.method === 'POST') {
    let json = '';
    for await (const chunk of req) json += chunk;
    const input = JSON.parse(json);
    posts.push({ path, input });
    if (client) return send(403, {});
    if (rejectNext) {
      const code = rejectNext;
      rejectNext = 0;
      return send(code, { error: 'Fixture conflict' });
    }
    if (path === '/scheduler') {
      const { creationKey, ...fields } = input;
      if (!creations.has(creationKey)) {
        const schedule = { ...fields, scheduleId: 'created-' + creations.size, createdAt: date, updatedAt: date, status: 'scheduled' };
        creations.set(creationKey, schedule);
        schedules.push(schedule);
      }
      if (lostResponse) { lostResponse = false; return send(503, {}); }
      return send(201, { schedule: creations.get(creationKey) });
    }
    if (path === '/scheduler/control') {
      const schedule = schedules.find(item => item.scheduleId === input.scheduleId);
      if (schedule.status !== 'scheduled' || schedule.updatedAt !== input.expectedUpdatedAt) return send(409, {});
      if (input.action === 'cancel') schedule.status = 'cancelled';
      else {
        schedule.request = input.request;
        schedule.updatedAt = '2030-01-02T00:00:00.000Z';
      }
      return send(200, { schedule });
    }
    if (path === '/triggers/rules') {
      const { triggerId, channelId, petId, source, request, enabled, expectedRevision, preview } = input;
      const literal = { triggerId, channelId, petId, source, request: request.trim(), enabled };
      if (preview) return send(200, { preview: literal });
      const trigger = {
        triggerId, channelId, enabled, revision: (expectedRevision ?? 0) + 1, managed: true,
        source: { kind: 'studio_event', eventSource: source.startsWith('schedule.') ? 'scheduler' : 'channel', type: source },
        target: { kind: 'pet', petId }, request: { template: literal.request },
      };
      const index = triggers.findIndex(row => row.triggerId === triggerId);
      if (index === -1) triggers.unshift(trigger);
      else triggers[index] = trigger;
      return send(200, { trigger });
    }
    if (path === '/triggers/control') {
      const next = { ...delivery, deliveryId: input.action === 'retry' ? input.deliveryId : 'new-attempt',
        idempotencyKey: 'attempt-' + posts.length, receipt: { invocationId: 'attempt-' + posts.length } };
      if (input.action === 'retry') Object.assign(failed, next);
      else deliveries.unshift(next);
      return send(202, { delivery: next });
    }
    return send(404, {});
  }
  reads.push({ path: req.url, client });
  if (holdNext && path === '/scheduler') {
    holdNext(() => send(200, { schedules: [{ ...schedules[0], request: 'Stale snapshot' }], lastEventSequence: 4 }));
    holdNext = undefined;
    return;
  }
  const channel = channels.find(item => item.channelId === url.searchParams.get('channelId')) ?? channels[0];
  const members = [{ kind: 'human', id: 'local', label: 'Operator', participantId: 'human:local' },
    ...pets.filter(pet => pet.channelId === channel.channelId).map(pet => ({ kind: 'pet', id: pet.petId, label: pet.name, participantId: 'pet:' + pet.petId }))];
  const values = {
    '/me': { clientId: 'local', scope: client ? 'client' : 'studio' },
    '/pets': { pets }, '/pets/records': { pets }, '/pet-definitions': { definitions: [] },
    '/scheduler': { schedules, lastEventSequence: 407, ...(!oldServer && { supportsEditing: true }) },
    '/triggers': { triggers, deliveries, lastEventSequence: 23, ...(!oldServer && { supportsRuleEditing: true }) },
    '/scheduler/events': { events: [{ scheduleId: 'weekly', occurredAt: date, eventType: 'created', sequence: 407 }] },
    '/triggers/events': { events: [{ deliveryId: 'original', triggerId: 'release-hook', occurredAt: date, eventType: 'accepted', sequence: 23 }] },
    '/notices': { notices: [] }, '/knowledge': { documents: [] },
    '/channels': { channels, nextAfter: channels.length, hasMore: false },
    '/channels/context': { channel, members, messages: [], viewerParticipantId: 'human:local', nextAfter: 0, nextBefore: 0, hasMore: false, hasEarlier: false },
    '/channels/sessions': { sessions: [] }, '/dispatch/queues': { queues: [] },
  };
  send(path in values ? 200 : 404, values[path] ?? {});
});

let browser;
let vite;
try {
  await mkdir(screenshots, { recursive: true });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  vite = await createVite({ root: app, server: { host: '127.0.0.1', port: Number(process.env.SCHEDULER_TEST_PORT ?? 5229), strictPort: true } });
  await vite.listen();
  const executablePath = process.env.SCHEDULER_BROWSER_EXECUTABLE || process.env.CHANNEL_BROWSER_EXECUTABLE;
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const page = await browser.newPage({ viewport: { width: 1366, height: 920 }, timezoneId: 'America/New_York' });
  const errors = [];
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  const button = name => page.getByRole('button', { name, exact: true });
  const field = name => page.locator('input, select, textarea').and(page.getByLabel(name, { exact: true }));
  const dialog = page.getByRole('dialog');
  const rows = page.locator('.auto-row');
  const row = hasText => rows.filter({ hasText });
  const click = name => button(name).click();
  const ready = () => page.locator('button[aria-label="Refresh automations"]:enabled').waitFor();
  const capture = name => page.screenshot({ path: resolve(screenshots, name + '.png'), animations: 'disabled' });
  const close = async () => { await click('Close'); await dialog.waitFor({ state: 'hidden' }); };
  const submitted = async () => { await dialog.waitFor({ state: 'hidden' }); await ready(); };
  const twice = () => dialog.locator('form').evaluate(form => { form.requestSubmit(); form.requestSubmit(); });
  await page.goto(vite.resolvedUrls.local[0]);
  await field('Studio HTTP URL').fill('http://127.0.0.1:' + server.address().port);
  await field('Studio bearer token').fill('studio-fixture');
  await click('Connect');
  await page.locator('.connection-state.connected').waitFor();
  await click('Automations');
  await ready();
  assert.equal(await field('Filter by Channel').inputValue(), 'x');
  assert.equal(await row('Separate Channel').count(), 0);
  assert.equal(await row('no-channel').count(), 0);
  assert.ok(reads.some(entry => entry.path === '/scheduler/events?after=207&limit=200'));
  assert.ok(reads.some(entry => entry.path === '/triggers/events?after=0&limit=200'));
  await capture('01-overview');

  await click('New schedule');
  assert.equal(await field('Pet').inputValue(), 'a');
  await field('Channel').selectOption('y');
  assert.equal(await field('Pet').inputValue(), '');
  assert.equal(await field('Pet').locator('option[value="a"]').count(), 0);
  await field('Channel').selectOption('z');
  await dialog.getByText(/No active Pets/).waitFor();
  assert.ok(await field('Pet').isDisabled());
  await field('Channel').selectOption('x');
  await field('Pet').selectOption('a');
  await field('Instruction').fill('Review the release checklist');
  await field('Run once').fill('2030-03-10T02:30');
  assert.ok(await button('Create schedule').isDisabled());
  await field('Run once').fill('2035-03-23T09:00');
  await capture('02-schedule');
  await twice();
  await dialog.getByText(/Outcome unknown/).waitFor();
  assert.equal(posts.length, 1);
  assert.ok(await button('Retry creation').isDisabled());
  await dialog.getByRole('checkbox').check();
  await click('Retry creation');
  await submitted();
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0], posts[1]);
  assert.equal(creations.size, 1);
  const { creationKey, ...created } = posts[0].input;
  assert.match(creationKey, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
  assert.deepEqual(created, { channelId: 'x', petId: 'a', request: 'Review the release checklist', runAt: '2035-03-23T13:00:00.000Z' });

  await row(created.request).click();
  await click('Edit schedule');
  await field('Instruction').fill('Review tomorrow’s release');
  await click('Save changes');
  await submitted();
  assert.deepEqual(posts.at(-1).input, { ...created, request: 'Review tomorrow’s release', action: 'edit', scheduleId: 'created-0', expectedUpdatedAt: date });
  await row('Review tomorrow').click();
  await click('Duplicate');
  assert.equal(await field('Run once').inputValue(), '');
  assert.equal(await field('Instruction').inputValue(), 'Review tomorrow’s release');
  await close();
  await row('Review tomorrow').click();
  await click('Cancel schedule');
  assert.equal(posts.length, 3);
  await click('Go back');
  await click('Cancel schedule');
  const shown = creations.get(creationKey);
  const cancel = { action: 'cancel', scheduleId: 'created-0', expectedUpdatedAt: shown.updatedAt };
  // Another writer edits the schedule while the confirmation is open.
  shown.request = 'Review the revised checklist';
  shown.updatedAt = '2030-01-03T00:00:00.000Z';
  await click('Confirm cancellation');
  await dialog.getByText(/409/).waitFor();
  await dialog.getByText(shown.request).waitFor();
  assert.deepEqual(posts.slice(3), [{ path: '/scheduler/control', input: cancel }]);
  assert.equal(shown.status, 'scheduled');
  assert.ok(await button('Cancel schedule').isDisabled());
  await close();

  await row(shown.request).click();
  await click('Cancel schedule');
  await click('Confirm cancellation');
  await submitted();
  assert.deepEqual(posts.at(-1).input, { ...cancel, expectedUpdatedAt: shown.updatedAt });
  assert.equal(shown.status, 'cancelled');
  await row('Prepare the release brief').click();
  await click('Edit schedule');
  await field('Instruction').fill('Keep my draft');
  schedules[0].updatedAt = '2030-01-01T12:05:00.000Z';
  rejectNext = 409;
  await click('Save changes');
  await dialog.getByText(/409/).waitFor();
  assert.ok(await button('Save changes').isDisabled());
  await click('Use latest version');
  assert.equal(await field('Instruction').inputValue(), 'Keep my draft');
  await close();
  await ready();

  await click('Triggers');
  await row('pull-requests').click();
  await dialog.getByText('payload.url').waitFor();
  assert.equal(await button('Edit trigger').count(), 0);
  await close();
  await click('New trigger');
  await field('Trigger ID').fill('invalid id');
  await field('When').selectOption('schedule.fired');
  await field('Instruction').fill('  Check {{payload}} literally.  ');
  assert.ok(await button('Preview trigger').isDisabled());
  await field('Trigger ID').fill('admission-note');
  await capture('03-trigger');
  await twice();
  await dialog.getByText('Check {{payload}} literally.', { exact: true }).waitFor();
  assert.equal(posts.at(-1).input.preview, true);
  assert.equal('expectedRevision' in posts.at(-1).input, false);
  await capture('04-preview');
  await click('Save trigger');
  await submitted();
  assert.deepEqual(posts.at(-1).input, { triggerId: 'admission-note', channelId: 'x', petId: 'a', source: 'schedule.fired',
    enabled: true, request: 'Check {{payload}} literally.' });
  await row('admission-note').click();
  await click('Edit trigger');
  await dialog.getByRole('checkbox').uncheck();
  await click('Preview trigger');
  await click('Save trigger');
  await submitted();
  assert.equal(posts.at(-1).input.expectedRevision, 1);
  assert.equal(posts.at(-1).input.enabled, false);
  await row('admission-note').getByText('Paused').waitFor();

  await click('Activity');
  await field('Activity filter').selectOption({ label: 'Event history' });
  await row('Schedule created').waitFor();
  await row('Delivery admitted').waitFor();
  await field('Activity filter').selectOption({ label: 'Trigger deliveries' });
  await row('release-15').click();
  assert.equal(await button('Retry').count(), 0);
  assert.equal(await button('Redeliver').count(), 0);
  await close();
  await row('release-17').click();
  await dialog.getByText(/no execution observed/).waitFor();
  const common = { petId: 'a', sessionId: 's1', scope: { namespace: 'channel', id: 'x' }, request: 'Check the release notes' };
  const resumed = { ...common, invocationId: 'resumed', resumesInvocationId: 'root' };
  emit('resident-pet', 'dispatch.waiting', { ...common, invocationId: 'root', pendingInterrupt: {
    interruptId: 'review-release', payload: { kind: 'human_review', interactions: [{
      interactionId: 'check', schemaVersion: 2, view: { kind: 'markdown', title: 'Confirm', body: 'Review the draft' },
      options: [{ id: 'approve', label: 'Approve', batchSubmission: 'defer' }],
    }] },
  } });
  await dialog.getByText('Awaiting review', { exact: true }).waitFor();
  await capture('08-review');
  emit('resident-pet', 'dispatch.running', resumed);
  emit('resident-pet', 'dispatch.message', { ...resumed, message: { type: 'message.completed', messageId: 'm1', text: 'Ready' } });
  emit('resident-pet', 'dispatch.completed', resumed);
  await dialog.getByText('invocation ended').waitFor();
  await dialog.getByText(/Unknown · output m1/).waitFor();
  emit('channel', 'channel.message.created', { messageId: 'saved-77', channelId: 'x', externalRef: 'm1', author: { kind: 'pet', id: 'a' } });
  await dialog.getByText(/Saved · message saved-77/).waitFor();
  await capture('05-receipt');
  emit('resident-pet', 'dispatch.message', { ...resumed, message: { type: 'message.completed', messageId: 'm2', text: 'Second output' } });
  emit('channel', 'channel.message_failed', { channelId: 'x', petId: 'a', sessionId: 's1', externalRef: 'm2', error: 'Synthetic write failed' });
  await dialog.getByText(/Synthetic write failed/).waitFor();
  const before = posts.length;
  await click('Redeliver');
  assert.equal(posts.length, before);
  await click('Go back');
  assert.equal(posts.length, before);
  await click('Redeliver');
  await click('Confirm redelivery');
  await submitted();
  assert.equal(posts.length, before + 1);
  assert.deepEqual(posts.at(-1), { path: '/triggers/control', input: { action: 'redeliver', deliveryId: 'original' } });
  await row('release-16').click();
  await click('Retry');
  await click('Confirm retry');
  await submitted();
  assert.deepEqual(posts.at(-1).input, { action: 'retry', deliveryId: 'failed' });
  await field('Filter by Channel').selectOption('');
  await row('no-channel').click();
  assert.equal(await button('Retry').count(), 0);
  await close();
  await field('Filter by Channel').selectOption('x');

  // Explicit Pet context wins in a Channel with more than one active Pet.
  pets.push({ petId: 'c', channelId: 'x', name: 'Editor' });
  emit('studio', 'pet.created', { petId: 'c' });
  await click('Back to Channel');
  await click('Automations for Editor');
  await ready();
  await click('New trigger');
  assert.equal(await field('Pet').inputValue(), 'c');
  await close();
  await click('Back to Channel');
  await click('Automations');
  await ready();
  await click('New schedule');
  assert.equal(await field('Pet').inputValue(), '');
  await field('Pet').selectOption('a');
  // A Pet disappears while a form is open. Its replacement must be selected explicitly.
  assert.equal(await field('Pet').inputValue(), 'a');
  pets = [{ ...pets[0], petId: 'new' }, pets[1]];
  emit('studio', 'pet.closed', { petId: 'a' });
  await dialog.getByText(/original destination/).waitFor();
  assert.equal(await field('Pet').inputValue(), '');
  assert.ok(await button('Create schedule').isDisabled());
  await field('Pet').selectOption('new');
  await close();
  assert.ok(!reads.some(entry => entry.path.startsWith('/channels/members')));

  await page.setViewportSize({ width: 390, height: 760 });
  await click('Overview');
  await capture('06-mobile');
  await click('New trigger');
  assert.equal(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth), true);
  await capture('07-mobile-trigger');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1366, height: 920 });

  oldServer = true;
  await click('Refresh automations');
  await ready();
  assert.ok(await button('New trigger').isDisabled());
  await row('Prepare the release brief').click();
  assert.equal(await button('Edit schedule').count(), 0);
  assert.equal(await button('Cancel schedule').count(), 1);
  await close();
  for (const status of [401, 403]) {
    await click('New schedule');
    await field('Instruction').fill('Verify access');
    await field('Run once').fill('2035-03-23T09:00');
    rejectNext = status;
    await click('Create schedule');
    await dialog.getByText(new RegExp(String(status))).waitFor();
    assert.ok(await button('Create schedule').isDisabled());
    await close();
  }

  // A delayed response must not survive a change of identity on the same Host.
  const held = new Promise((done, reject) => {
    const timeout = setTimeout(() => reject(new Error('No scheduler refresh')), 10000);
    holdNext = release => { clearTimeout(timeout); done(release); };
  });
  await click('Refresh automations');
  const delayedRead = await held;
  await click('Connection');
  await field('Studio bearer token').fill('client-fixture');
  await click('Connect');
  await page.locator('.connection-state.connected').waitFor();
  delayedRead();
  await page.getByRole('heading', { name: 'Planning', exact: true }).waitFor();
  assert.equal(await button('Automations').count(), 0);
  assert.equal(await button('Trigger').count(), 0);
  assert.equal(await page.getByText('Stale snapshot').count(), 0);
  assert.ok(!reads.some(entry => entry.client && /^\/(scheduler|triggers)/.test(entry.path)));
  assert.deepEqual(errors, []);
  console.log('Automations fixture passed. Screenshots in ' + screenshots);
} finally {
  await browser?.close();
  for (const stream of streams) stream.end();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  await vite?.close();
}
