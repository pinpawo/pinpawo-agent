import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AutomationDialog, type Editor } from '../src/automations/AutomationDialog';
import { localTime, scheduleTime, type Rule, type Schedule, type Snapshot } from '../src/automations/model';

const updatedAt = '2029-10-01T00:00:00.000Z';
const schedule: Schedule = {
  scheduleId: 'test', channelId: 'alpha', petId: 'first', request: 'Draft instruction',
  runAt: '2030-11-03T06:35:45.010Z', status: 'scheduled', createdAt: updatedAt, updatedAt,
};
const newer: Schedule = {
  ...schedule, updatedAt: '2029-10-01T00:00:00.001Z', request: 'Concurrent edit',
  runAt: '2030-11-03T05:35:12.345Z', petId: 'second',
};

function editor(latest: Schedule, changes: Partial<Snapshot> = {}, panel: Editor = { kind: 'editSchedule', schedule }) {
  const data: Snapshot = {
    channels: [{ channelId: 'alpha', title: 'Alpha', createdBy: { kind: 'human', id: 'test' }, createdAt: updatedAt, updatedAt }],
    pets: ['first', 'second'].map(petId => ({ channelId: 'alpha', petId, name: 'Pet' })),
    schedules: [latest], triggers: [], deliveries: [], schedulerEvents: [], triggerEvents: [],
    supportsEditing: true, supportsRuleEditing: true, ...changes,
  };
  return renderToStaticMarkup(<AutomationDialog connection={{ url: '', headers: {} }} data={data}
    observations={{ messages: [], dispatches: [] }} panel={panel}
    scope={{ channelId: 'alpha' }} blocked={false} connected
    onClose={() => {}} reload={() => {}} onOpen={() => {}} onSaved={() => {}} />);
}

test('an unchanged time keeps both occurrences of the repeated minute distinct, including the last milliseconds', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(updatedAt) });
  const zone = process.env.TZ;
  try {
    for (const [tz, input] of [['America/New_York', '2030-11-03T01:35'], ['Asia/Shanghai', '2030-11-03T14:35']]) {
      process.env.TZ = tz;
      assert.equal(localTime(new Date(schedule.runAt)), input);
      const markup = editor(schedule);
      assert.ok(markup.includes(tz));
      assert.ok(markup.includes('2030-11-03 06:35:45.010 UTC'));
      assert.ok(markup.includes(`value="${input}"`));
      assert.doesNotMatch(markup, /<button[^>]*disabled[^>]*>Save changes/);
      const at = Date.parse(schedule.runAt);
      assert.equal(scheduleTime(input, at - 1, schedule.runAt).runAt, schedule.runAt);
      assert.equal(scheduleTime(input, at, schedule.runAt).runAt, undefined);
    }
    process.env.TZ = 'America/New_York';
    assert.equal(scheduleTime('2030-11-03T01:35', 0, newer.runAt).runAt, newer.runAt);
    assert.equal(scheduleTime('2030-11-03T01:35', 0).runAt, undefined);
    assert.equal(scheduleTime('2030-11-03T01:35', 0, '2030-11-03T01:35:45').runAt, undefined);
    assert.equal(scheduleTime('2030-03-02T10:00', 0, '2030-02-30T15:00:00Z').runAt, undefined);
    assert.equal(scheduleTime('2030-11-03T01:36', 0, schedule.runAt).runAt, undefined);
    assert.equal(scheduleTime('2030-11-03T02:35', 0, schedule.runAt).runAt, '2030-11-03T07:35:00.000Z');
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test('a stale edit shows the latest fields alongside the draft and requires explicit version selection', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(updatedAt) });
  const markup = editor(newer);
  assert.match(markup, /<textarea[^>]*>Draft instruction<\/textarea>/);
  assert.match(markup, /<option value="first" selected/);
  assert.ok(markup.includes('Concurrent edit'));
  assert.ok(markup.includes('05:35:12.345 UTC'));
  assert.ok(markup.includes('06:35:45.010 UTC'));
  assert.match(markup, /<button type="button">Use latest version/);
  assert.match(markup, /<button[^>]*disabled[^>]*>Save changes/);
});

test('a claimed schedule, missing row or lost edit support cannot be overwritten or recreated from the editor', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(updatedAt) });
  const claimed = editor({ ...newer, status: 'dispatching' });
  assert.match(claimed, /claimed/i);
  for (const markup of [claimed, editor({ ...newer, status: 'dispatched' }), editor({ ...newer, status: 'cancelled' }),
    editor(newer, { schedules: [] }), editor(newer, { supportsEditing: false })]) {
    assert.match(markup, /<textarea[^>]*>Draft instruction<\/textarea>/);
    assert.match(markup, /<button[^>]*disabled[^>]*>Save changes/);
    assert.doesNotMatch(markup, /Use latest version|Cancel schedule|Create schedule|Duplicate/);
  }
});

test('a changed trigger revision blocks preview and only a managed rule can be adopted', () => {
  const rule: Rule = {
    triggerId: 'daily', managed: true, revision: 1, enabled: true, channelId: 'alpha',
    target: { kind: 'pet', petId: 'first' }, request: { template: 'Draft instruction' },
    source: { kind: 'studio_event', eventSource: 'scheduler', type: 'schedule.fired' },
  };
  const latest = { ...rule, revision: 2, enabled: false, request: { template: 'Concurrent edit' } };
  const panel: Editor = { kind: 'editRule', rule };
  const markup = editor(schedule, { triggers: [latest] }, panel);
  assert.match(markup, /<textarea[^>]*>Draft instruction<\/textarea>/);
  assert.ok(markup.includes('Concurrent edit'));
  assert.ok(markup.includes('Use latest version'));
  assert.match(markup, /<button[^>]*type="submit"[^>]*disabled/);
  const readOnly = editor(schedule, { triggers: [{ ...latest, managed: false }] }, panel);
  assert.doesNotMatch(readOnly, /Use latest version/);
  assert.match(readOnly, /<button[^>]*type="submit"[^>]*disabled/);
});
