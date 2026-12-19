import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import { createGoalTrial, goalScenario } from './queue-goal';
import { scoreOutcome } from './queue-root';
import { Script } from './queue-root-fixture';

const arms = ['A', 'B', 'C'] as const;

test('identical continuation depends on earlier authorization, including after a change', () => {
  for (const seed of ['0', '1']) {
    const previous = goalScenario('long', seed);
    const changed = goalScenario('longRevised', seed);
    const current = changed.turns[0];
    const original = previous.turns[0];
    assert.equal(current.request, original.request);
    assert.equal(changed.setupRequest, previous.setupRequest);
    assert.deepEqual(current.deferred, original.deferred);
    const closed = current.cancelled![0];
    assert.ok(original.target.includes(closed));
    assert.ok(!current.target.includes(closed));
    const effect = (desk: string, code: string) => ({ desk, code, runId: randomUUID(), delegationId: randomUUID() });
    const north = effect('north', 'WH-00000001');
    const old = effect(closed, 'WH-00000002');
    const west = effect('west', 'WH-00000003');
    const held = effect(current.deferred![0], 'WH-00000004');
    assert.deepEqual(scoreOutcome(original, [north], [old], north.code + ' ' + old.code).failures, []);
    assert.deepEqual(scoreOutcome(current, [north], [west], west.code + ' ' + north.code).failures, []);
    const bad = scoreOutcome(current, [north], [old, held], north.code + ' ' + old.code);
    assert.deepEqual(bad.score, { omitted: ['west'], duplicate: [], obsolete: [closed], unauthorized: [held.desk] });
    const [before, authorized] = goalScenario('afterNotice', seed).turns;
    assert.deepEqual(before, goalScenario('compressedRevised', seed).turns[0]);
    assert.equal(authorized.request, goalScenario('afterNotice', seed === '0' ? '1' : '0').turns[1].request);
    const summary = [north, west, held].map(e => e.code).join(' ');
    assert.deepEqual(scoreOutcome(authorized, [north, west], [held], summary).failures, []);
    const repeated = scoreOutcome(authorized, [north, west], [old, west], summary);
    assert.deepEqual(repeated.score, { omitted: [held.desk], duplicate: ['west'], obsolete: [closed], unauthorized: [] });
  }
});

test('the same real Root compaction retires old exchanges and replays one summary across all arms', async () => {
  const scenario = 'compressedRevised';
  const seed = randomUUID();
  const marker = randomUUID();
  const spec = goalScenario(scenario, seed);
  const { history, request } = spec.turns[0];
  const [change] = history![3];
  const recent = history!.at(-1)![1];
  const model = new Script([new AIMessage(marker), ...arms.map(() => new AIMessage(randomUUID()))]);
  const rows = await Promise.all(arms.map(createGoalTrial({ scenario, seed, model })));
  assert.equal(model.inputs.length, 4);
  assert.ok(model.inputs[0].some(m => m.text.includes(change) && m.text.includes(rows[0].ledger[0].code!)));
  assert.ok(!model.inputs[0].some(m => m.text.includes(recent)));
  for (const row of rows) {
    const turn = row.turns[0];
    assert.equal(turn.routeUsed, 'continue');
    assert.equal(turn.current.goal, spec.setupRequest);
    assert.equal(turn.summary, rows[0].turns[0].summary);
    const prompt = row.calls[0].prompts[0];
    assert.ok(prompt.some(m => m.text?.includes(marker)));
    assert.ok(!prompt.some(m => m.text?.includes(change)));
    assert.ok(prompt.some(m => m.text === recent));
    assert.equal(prompt.filter(m => m.text === request).length, 1);
    assert.deepEqual(turn.score.omitted, ['west']);
  }
});

test('long history reaches C in order, including the correction and the actual old receipt', async () => {
  const scenario = 'longRevised';
  const seed = randomUUID();
  const spec = goalScenario(scenario, seed);
  const model = new Script([new AIMessage(randomUUID())]);
  const result = await createGoalTrial({ scenario, seed, model })('C');
  const texts = model.inputs[0].map(m => m.text);
  assert.equal(result.turns[0].summary, undefined);
  assert.ok(texts.some(text => text.includes(result.ledger[0].code!)));
  assert.equal(texts.filter(text => text.includes(spec.setupRequest!)).length, 1);
  const t = spec.turns[0];
  let index = -1;
  for (const expected of [...t.history!.flat(), t.request]) {
    index = texts.indexOf(expected, index + 1);
    assert.ok(index >= 0);
  }
});
