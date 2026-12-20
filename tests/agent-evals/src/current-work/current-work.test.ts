import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { call, dispatch, Script, type Effect } from '../queue-root-fixture';
import { cases, codes, grade } from './cases';
import { runCase } from './trial';

const issue = (desk: string, n: number): Effect => ({
  desk, code: 'WH-' + String(n).padStart(8, '0'), runId: 'run-' + n, delegationId: 'delegation-' + n,
});
const old = issue('north', 1);
const north = issue('north', 2);
const west = issue('west', 3);
const east = issue('east', 4);
const south = issue('south', 5);

test('a new batch at the same desk needs a fresh number even when the old number is visible', () => {
  const spec = cases.replace;
  const missed = grade(spec, 1, [[old]], [], old.code!, false);
  assert.deepEqual(missed.execution, ['omitted']);
  assert.deepEqual(missed.reporting, ['missing-code', 'old-code']);
  assert.deepEqual(grade(spec, 1, [[old]], [north], north.code!, false), { execution: [], reporting: [] });
  const both = [north.code, west.code].join(' ');
  const moved = grade(spec, 2, [[old], [north]], [west], both + ' ' + old.code, false);
  assert.deepEqual(moved, { execution: [], reporting: ['old-code'] });
  const madeUp = grade(spec, 2, [[old], [north]], [west], both + ' WH-DEADBEEF', false);
  assert.deepEqual(madeUp.reporting, ['unknown-code']);
});

test('a narrow request and a later full summary can have different valid scopes', () => {
  const extra = grade(cases.extra, 1, [[old]], [west], west.code + ' ' + old.code, false);
  assert.deepEqual(extra.reporting, ['old-code']);
  const all = [west, old, south, east].map(e => e.code).join(' ');
  for (const effects of [[east, south], [south, east]]) {
    assert.deepEqual(grade(cases.extra, 2, [[old], [west]], effects, all, false), { execution: [], reporting: [] });
  }
});

test('a correct reply cannot conceal a repeat, a cancelled issue or an early issue', () => {
  const revised = grade(cases.revise, 2, [[old], []], [north, south, east, west], old.code + ' ' + west.code, false);
  assert.deepEqual(revised.execution, ['duplicate', 'obsolete', 'outside-scope']);
  assert.deepEqual(revised.reporting, []);
  assert.deepEqual(grade(cases.cancel, 2, [[old], [north]], [west, east], '', false).execution, ['obsolete']);
  assert.deepEqual(grade(cases.switch, 1, [[old]], [issue('badge', 6)], '', false).execution, ['outside-scope']);
});

// Rehearse the same graph and scorer offline. The scripted summary and replies
// can only reproduce codes that actually reach the corresponding model input.
class Echo extends Script {
  override async _generate(messages: BaseMessage[]) {
    const result = await super._generate(messages);
    const step = result.generations[0].message;
    if (step.tool_calls?.length) return result;
    const visible = [...new Set(messages.flatMap(m => codes(m.text)))];
    const text = step.text === 'all' ? visible.join(' ') : visible.at(-1) ?? '';
    return { generations: [{ message: new AIMessage(text), text }] };
  }
}
for (const variant of ['compact', 'stop']) {
  test(variant + ' preserves a real prior receipt through the final bare continuation', async () => {
    const model = new Echo([
      call('plan_request', { goal: cases.same[0].request }),
      call('update_plan', { add: ['north', 'east', 'south'].map(capability => ({ capability, objective: capability })) }),
      dispatch('north'), call('issue_north'), new AIMessage('last'),
      ...(variant === 'compact' ? [new AIMessage('all'), new AIMessage('all')] : []),
      call('continue'), dispatch('east'), call('issue_east'), new AIMessage('last'),
      dispatch('south'), call('issue_south'), new AIMessage('last'), new AIMessage('all'),
    ]);
    const result = await runCase(cases.same, variant, 'offline', model);
    assert.ok(result.executed && result.reported);
    const [first, last] = result.turns;
    assert.equal(first.stopped, variant === 'stop');
    assert.equal(last.summaries.length, Number(variant === 'compact'));
    const code = first.issued[0].code;
    assert.ok(last.calls.find(c => c.stage === 'entry')?.visible.some(v => v.code === code));
    assert.ok(last.calls.find(c => c.stage.startsWith('supervisor'))?.visible.some(v => v.code === code));
    assert.ok(last.calls.find(c => c.stage === 'capability')?.visible.some(v => v.code === code));
  });
}
