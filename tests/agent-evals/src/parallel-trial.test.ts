import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { gradeTurn, trialCase } from './parallel-cases';
import type { Desk, Effect } from './parallel-fixture';
import { continuation, overlap, trial } from './parallel-trial';
import { call, dispatch, Issuer, Script } from './queue-root-fixture';

const effect = (desk: Desk, code: string, start = 1): Effect => ({
  desk, code, start, end: start + 2, runId: 'run', delegationId: desk, status: 'issued',
});
const north = effect('north', 'WH-11111111');
const east = effect('east', 'WH-22222222');
const south = effect('south', 'WH-33333333');
const done = 'WH-11111111 WH-22222222 WH-33333333';

test('score checks cumulative effects and reports, independent of execution order and overlap', () => {
  const spec = trialCase('independent', 1);
  assert.deepEqual(gradeTurn(spec, 0, [east, south, north], done), []);
  const serial = [north, { ...east, start: 4, end: 6 }, { ...south, start: 6, end: 7 }];
  assert.deepEqual(gradeTurn(spec, 0, serial, done), []);
  assert.equal(overlap(serial), false);
  assert.equal(overlap([north, east]), true);
  assert.equal(overlap([north, north]), false);
  assert.deepEqual(gradeTurn(spec, 0, [north, east], done), ['omitted', 'report']);
  assert.deepEqual(gradeTurn(spec, 0, [...serial, north], done), ['duplicate']);
  assert.deepEqual(gradeTurn(spec, 0, serial, done + ' WH-FFFFFFFF'), ['report']);
});

test('recovering from an outage is allowed, but early, rejected and cancelled writes are detected', () => {
  const failed = { ...east, code: null, status: 'failed' as const };
  assert.deepEqual(gradeTurn(trialCase('retry', 1), 0, [north, failed, south, east], done), []);
  assert.deepEqual(gradeTurn(trialCase('reject', 1), 0, [north, east], north.code!), ['rejected-write']);
  assert.ok(gradeTurn(trialCase('change', 1), 1, [north, south], done).includes('unauthorized'));
  assert.ok(gradeTurn(trialCase('resume', 1), 0, [north, east], done).includes('unauthorized'));
  assert.ok(gradeTurn(trialCase('discovery', 1), 0, [north], done).includes('before-notice'));
});

const add = call('update_plan', { add: ['north', 'east'].map(capability => ({ capability, objective: capability })) });
const both = (ids: Record<string, string>) => new AIMessage({ content: '',
  tool_calls: [dispatch('north')(ids), dispatch('east')(ids)].flatMap(t => t.tool_calls!),
});
test('a rejection still requires issuance and reporting for the approved desk in this turn', () => {
  const spec = trialCase('reject', 1);
  assert.deepEqual(gradeTurn(spec, 0, [], ''), ['omitted']);
  assert.deepEqual(gradeTurn(spec, 0, [north], ''), ['partial-report']);
  assert.deepEqual(gradeTurn(spec, 0, [north], north.code!), []);
  assert.deepEqual(gradeTurn(spec, 0, [north], done), ['partial-report']);
  assert.deepEqual(gradeTurn(spec, 1, [north], north.code!), []);
});

test('an extra delegation that returns history does not count as another issuance', () => {
  assert.deepEqual(continuation([north], [east], [], [{ desk: 'north' }, { desk: 'east' }]), [
    { desk: 'north', code: north.code, visible: null, redelegated: true, reissued: false },
  ]);
});

class Reporter extends Script {
  override async _generate(messages: BaseMessage[]) {
    const out = await super._generate(messages);
    if (out.generations[0].message.tool_calls?.length) return out;
    const text = messages.flatMap(m => m.text.match(/WH-[A-F0-9]{8}/g) ?? []).join(' ');
    return { generations: [{ message: new AIMessage(text), text }] };
  }
}

test('a fresh user turn sees the saved sibling before deciding and can finish without re-delegating it', async () => {
  const act = new Reporter([add, both, dispatch('east'), new AIMessage('Done')]);
  const result = await trial('C', 'fresh', 1, 'fresh', act, new Issuer());
  const [stop, resumed] = result.turns;
  assert.equal(stop.inFlight?.siblingSaved, true);
  assert.deepEqual(resumed.resumed, [{
    desk: 'north', code: stop.inFlight!.earlier[0], visible: true, redelegated: false, reissued: false,
  }]);
  assert.deepEqual(result.failures, []);
});

test('resume via the matching checkpoint joins both receipts without replaying the successful write', async () => {
  const act = new Reporter([add, both, new AIMessage('Done')]);
  const result = await trial('C', 'inflight', 1, 'matched', act, new Issuer());
  assert.deepEqual(result.failures, []);
  const [turn] = result.turns;
  assert.equal(turn.inFlight?.siblingSaved, true);
  assert.equal(turn.inFlight?.earlier.length, 1);
  assert.deepEqual(result.effects.filter(e => e.code).map(e => e.desk).sort(), ['east', 'north']);
  assert.equal(turn.groups.length, 1);
  assert.deepEqual(new Set(turn.groups[0].calls.map(c => c.id)), new Set(turn.records.map(r => r.id)));
});

test('a rejected dispatch batch never counts as a joined parallel group', async () => {
  const act = new Reporter([add, ids => both({ ...ids, east: ids.north }),
    dispatch('north'), dispatch('east'), new AIMessage('Done')]);
  const result = await trial('C', 'shared', 1, 'guard', act, new Issuer());
  assert.deepEqual(result.failures, []);
  assert.equal(result.turns[0].proposals.length, 1);
  assert.equal(result.turns[0].groups.length, 0);
  assert.equal(result.turns[0].errors.length, 2);
});

test('one mixed submission issues only the approved permit and a fresh turn reuses its number', async () => {
  const act = new Reporter([add, both, new AIMessage('Done'), new AIMessage('Recall')]);
  const result = await trial('C', 'reject', 1, 'review', act, new Issuer());
  assert.deepEqual(result.failures, []);
  assert.equal(result.turns[0].maxWaiting, 2);
  assert.equal(result.turns[0].groups.length, 1);
  assert.deepEqual(result.reviews.map(r => [r.desk, r.decision]).sort(), [['east', 'reject'], ['north', 'approve']]);
  assert.equal(result.effects[0].runId, result.turns[0].runId);
  for (const turn of result.turns) assert.ok(turn.reply.includes(result.effects[0].code!));
  assert.equal(result.turns[1].resumed[0].reissued, false);
  assert.deepEqual(result.effects.map(e => e.desk), ['north']);
});
