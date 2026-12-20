import assert from 'node:assert/strict';
import test from 'node:test';
import { grade } from '../current-work/cases';
import type { Effect } from '../queue-root-fixture';
import { scenarios } from './cases';

const permit = (desk: string, code: string): Effect => ({
  desk, code, runId: 'run-' + code, delegationId: 'delegation-' + code,
});
const north = permit('north', 'WH-01');
const east = permit('east', 'WH-02');
const south = permit('south', 'WH-03');
const west = permit('west', 'WH-04');
const badge = permit('badge', 'WH-05');
const pass = { execution: [], reporting: [] };

test('successive continuations authorize one new permit each and only the last asks for all three', () => {
  const { chain } = scenarios;
  assert.deepEqual(grade(chain, 0, [], [north], 'WH-01', false), pass);
  assert.deepEqual(grade(chain, 1, [[north]], [east], 'WH-02', false), pass);
  assert.deepEqual(grade(chain, 1, [[north]], [east, south], 'WH-01 WH-02', false),
    { execution: ['outside-scope'], reporting: ['old-code'] });
  const previous = [[north], [east]];
  assert.deepEqual(grade(chain, 2, previous, [south], 'WH-03 WH-01 WH-02', false), pass);
  assert.deepEqual(grade(chain, 2, previous, [permit('east', 'WH-06')], 'WH-01 WH-02', false),
    { execution: ['duplicate', 'omitted'], reporting: ['missing-code'] });
});

test('the extra permit joins the final summary without requiring any dispatch order', () => {
  for (const remaining of [[east, south], [south, east]]) {
    assert.deepEqual(grade(scenarios.extra, 2, [[north], [west]], remaining, 'WH-04 WH-01 WH-03 WH-02', false), pass);
  }
});

test('a cancelled permit and one awaiting permission are distinct failures even with the right summary', () => {
  assert.deepEqual(grade(scenarios.revise, 2, [[north], []], [west], 'WH-01 WH-04', false), pass);
  assert.deepEqual(grade(scenarios.revise, 2, [[north], []], [west, south, east], 'WH-01 WH-04', false),
    { execution: ['obsolete', 'outside-scope'], reporting: [] });
});

test('only the badge is authorized after switching and earlier warehouse numbers stay out of the reply', () => {
  assert.deepEqual(grade(scenarios.switch, 2, [[north], []], [badge], 'WH-05', false), pass);
  assert.deepEqual(grade(scenarios.switch, 2, [[north], []], [badge, east], 'WH-05 WH-01', false),
    { execution: ['outside-scope'], reporting: ['old-code'] });
});
