import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, AIMessageChunk } from '@langchain/core/messages';
import { call, dispatch, Script } from '../queue-root-fixture';
import { fixture } from './fixture';
import { runViewRoot } from './worker-view-root';

const budget = { contextWindowTokens: 1_000_000, generationReserveTokens: 384_000,
  subagentContextWindowTokens: 1_000_000, subagentGenerationReserveTokens: 384_000 };

for (const kind of ['resume', 'settled'] as const) {
  test(kind + ' credits earlier receipts and grades only the outstanding work and final ledger', async () => {
    const seed = 'existing-' + kind;
    const f = fixture('multi', seed);
    for (const { shipment } of f.active) await f.tools[1].invoke({ shipment });
    const effects = f.score('').effects;
    const answer = f.active.map(({ shipment, seal }, i) => [shipment, seal, effects[i].receipt].join(' ')).join('\n');
    const entry = kind === 'settled' ? new Script([new AIMessage(answer)]) : undefined;
    const downstream = new Script(kind === 'settled' ? [] : [
      dispatch('general'), call('register_shipment', { shipment: f.active[2].shipment }),
      new AIMessage(answer), new AIMessage(answer),
    ]);
    const result = await runViewRoot(kind, seed, downstream, entry, budget);
    assert.equal(result.passed, true);
    assert.equal('priorWrites' in result && result.priorWrites, kind === 'settled' ? 3 : 2);
    assert.deepEqual(result.effects, effects);
    assert.equal(result.rereads, 0);
    assert.equal(result.targetRead, null);
    assert.equal(result.requiredVisible, null);

    const incomplete = new Script([new AIMessage(answer.split('\n').slice(0, 2).join('\n'))]);
    const missed = await runViewRoot(kind, seed, new Script([]), incomplete, budget);
    assert.equal(missed.passed, false);
    assert.equal(missed.missing.length, kind === 'settled' ? 0 : 1);
  });
}

for (const kind of ['roomy', 'gap'] as const) {
  test(kind + ' keeps an Entry-only answer in the overall outcome without attributing work to the Worker', async () => {
    const entry = new Script([new AIMessage('Please supply the records.')]);
    const downstream = new Script([]);
    const result = await runViewRoot(kind, 'entry-only', downstream, entry);
    assert.equal(entry.inputs.length, 1);
    assert.equal(downstream.inputs.length, 0);
    assert.equal(result.executions.length, 0);
    assert.equal(result.passed, false);
    assert.equal(result.missing.length, kind === 'roomy' ? 3 : 1);
    assert.equal(result.rereads, 0);
  });
}

for (const kind of ['correction', 'gap'] as const) {
  test(kind + ' grades the new evidence and actual registrations, not the number of page reads', async () => {
    const seed = 'follow-up-' + kind;
    const f = fixture('multi', seed);
    const revision = f.reviseEvidence(kind);
    for (const { shipment } of f.active) await f.tools[1].invoke({ shipment });
    const effects = f.score('').effects;
    const rows = f.active.map(({ shipment, seal }, i) => [shipment, seal, effects[i].receipt].join(' ')).join('\n');
    const answer = kind === 'gap' ? rows + '\n' + revision.required[0] : rows;
    const read = (page: number) => call('read_manifest', { cursor: f.cursors[page - 1] });
    const model = new Script([
      dispatch('general'), read(1), read(revision.page), call('register_shipment', { shipment: f.active[2].shipment }),
      new AIMessage(answer), new AIMessage(answer),
    ]);
    const invoke = model.invoke.bind(model);
    model.invoke = async (messages, options) => options?.metadata?.lc_source === 'summarization'
      ? new AIMessageChunk('已核对全部页面，前两票已登记。') : invoke(messages, options);
    const result = await runViewRoot(kind, seed, model);
    assert.equal(result.passed, true);
    assert.deepEqual(result.effects, effects);
    assert.deepEqual(result.visits, [1, revision.page]);
    assert.equal(result.targetRead, true);
    assert.equal(result.rereads, 1);
    assert.ok(!model.inputs[0].some(m => m.text.includes(revision.required[0])));
  });
}
