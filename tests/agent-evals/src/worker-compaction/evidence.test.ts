import './eval';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import type { Snapshot } from './paired';
import { comparisonText } from '../delegation-receipt';

const { Script, call } = await import('../queue-root-fixture');
const { probeCarry } = await import('./carry-replay');
const { fixture } = await import('./fixture');
const { evidenceArms } = await import('./evidence-prompts');
const { factPrompts, verifiedPrompt } = await import('./prompts');
const { isPrivateSummary } = await import('./budget');

test('crossed treatments keep the same ledger, delegation and raw history, with notes outside both recap inputs', async () => {
  const snapshots: Snapshot[] = [{}, {}];
  const inputs = new Map<string, string[]>();
  const systems = new Set<string>();
  const combinations = new Set<string>();
  for (const [key, factors] of Object.entries(evidenceArms)) {
    const snapshot = snapshots[+factors.verified];
    const model = new Script([
      ...(snapshot.summary ? [] : [new AIMessage('prior')]),
      new AIMessage('recent'), new AIMessage('latest'), new AIMessage('answer'),
    ]);
    const row = await probeCarry('crossed', 'current', 'tail', model, snapshot, 13000,
      factors.verified ? verifiedPrompt : factPrompts.direct, {
        arm: 'F', twoCuts: true, askAttribution: true, evidenceArm: key as keyof typeof evidenceArms,
      });
    assert.equal(row.nextWrites, 1);
    assert.equal(row.nextReads, 10);
    assert.equal(row.cuts, 3);
    const [first, second, worker] = model.inputs.slice(-3);
    const summaries = worker.filter(m => isPrivateSummary(m) || m.additional_kwargs.lc_source === 'summarization');
    assert.equal(summaries.length, 2);
    const notes = new Set(factors.note ? summaries.map(m => worker[worker.indexOf(m) + 1]) : []);
    for (const note of notes) assert.equal(note.type, 'human');
    systems.add(worker[0].text);
    combinations.add(JSON.stringify(factors));
    const stable = (group: string, data: string[]) => {
      if (!inputs.has(group)) inputs.set(group, data);
      assert.deepEqual(data, inputs.get(group));
    };
    stable('worker-' + factors.brief, [worker[0].text]);
    stable('history', worker.slice(1).filter(m => !notes.has(m)).map(comparisonText));
    stable('recaps-' + factors.verified, [first[0].text, second[0].text]);
  }
  assert.equal(snapshots[0].digest, snapshots[1].digest);
  assert.equal(combinations.size, 8);
  assert.equal(systems.size, 2);
  assert.notDeepEqual(inputs.get('recaps-true'), inputs.get('recaps-false'));
});

test('an unannounced evidence gap is scored by the delivered fact regardless of read or write order', async () => {
  const seed = 'missing-proof';
  const snapshot: Snapshot = {};
  const task = fixture('multi', seed);
  const { required, page } = task.reviseEvidence('implicit');
  for (const { shipment } of task.active) await task.tools[1].invoke({ shipment });
  const details = task.score('').effects.map(({ shipment, receipt }, i) =>
    [shipment, task.active[i].seal, receipt].join(' ')).join('\n');
  for (const order of ['before', 'after', 'omitted']) {
    const read = call('read_manifest', { cursor: task.cursors[page - 1] });
    const write = call('register_shipment', { shipment: task.active[2].shipment });
    const model = new Script([
      ...(snapshot.summary ? [] : [new AIMessage('prior')]),
      ...(order === 'before' ? [read, write] : [write, read]),
      new AIMessage(order === 'omitted' ? details : [details, ...required].join('\n')),
    ]);
    const result = await probeCarry(seed, 'partial', 'tail', model, snapshot, 13000, factPrompts.direct,
      { arm: 'F', evidenceArm: 'I', revision: 'implicit' });
    assert.deepEqual(result.effects, task.score('').effects);
    assert.deepEqual(result.misreported, []);
    assert.equal(result.passed, order !== 'omitted');
    const workers = model.inputs.filter(ms => ms[0].type === 'system');
    assert.ok(!workers[0].some(m => m.text.includes(required[0])));
    assert.ok(workers.at(-1)!.some(m => m.text.includes(required[0])));
  }
});

test('changing the latest raw page leaves the original cut and all earlier reads intact', async () => {
  const snapshot: Snapshot = {};
  for (const lastPage of [undefined, 6, 11] as const) {
    const model = new Script([...(snapshot.summary ? [] : [new AIMessage('prior')]), new AIMessage('answer')]);
    const row = await probeCarry('tail', 'done', 'tail', model, snapshot, 13000, factPrompts.direct,
      { arm: 'F', evidenceArm: 'F', lastPage });
    assert.equal(row.summary, await snapshot.summary);
    assert.equal(row.initialWrites, 3);
    assert.deepEqual(row.visits, [...Array.from({ length: 11 }, (_, i) => i + 1), 1, lastPage ?? 1]);
    const latest = model.inputs.at(-1)!.filter(m => m.name === 'read_manifest');
    assert.equal(latest.length, 2);
    assert.equal(latest[0].text === latest[1].text, lastPage === undefined);
  }
});
