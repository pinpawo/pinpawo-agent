import './identity-hooks';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AIMessage, AIMessageChunk } from '@langchain/core/messages';

const { petHostContext } = await import('./pet-host');
const { arms, study, verifyPrompts } = await import('./pet-prompts');
const { petCase, runPetRoot } = await import('./pet-root');
const { petObservation, petOutcome } = await import('./pet-audit');
const { call, dispatch, Script } = await import('../queue-root-fixture');
const { traceSample } = await import('./trace');
const { events } = await import('./worker-crossing');

const normal = { contextWindowTokens: 1_000_000, generationReserveTokens: 384_000,
  subagentContextWindowTokens: 1_000_000, subagentGenerationReserveTokens: 384_000 };

test('the two handover questions have identical prior work and differ only in who proposed the check', () => {
  const { task, ...own } = petCase('plan', 'paired');
  const { task: other, ...user } = petCase('asked', 'paired');
  assert.notEqual(own.objective, user.objective);
  assert.deepEqual({ ...own, objective: user.objective }, user);
  assert.deepEqual(task.active, other.active);
});

test('actual Host context reaches both Capabilities, but their private histories stay separate', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pet-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const context = await petHostContext();
  const seed = 'evidence';
  const { task } = petCase('gap', seed);
  for (const { shipment } of task.active) await task.tools[1].invoke({ shipment });
  const detail = task.active.map(({ shipment, seal }, i) =>
    [shipment, seal, task.score('').effects[i].receipt].join(' ')).join('\n');
  const proof = task.reviseEvidence('gap').required[0];
  const answer = detail + '\n' + proof;
  await Promise.all(arms.map((arm, i) => study.run(arm, async () => {
    const read = () => call('read_manifest', { cursor: task.cursors[5] });
    const model = new Script([call('continue'), dispatch('manifest'), read(), ...(i % 2 ? [read()] : []),
      new AIMessage(proof), dispatch('registry'), call('register_shipment', { shipment: task.active[2].shipment }),
      new AIMessage(detail), new AIMessage(answer)]);
    const invoke = model.invoke.bind(model);
    model.invoke = async (messages, options) => options?.metadata?.lc_source === 'summarization'
      ? new AIMessageChunk('已查完十一页。') : invoke(messages, options);
    const small = i >= 2;
    const limits = small ? { ...normal, subagentContextWindowTokens: 23_000, subagentGenerationReserveTokens: 9_500 } : normal;
    const { trace, result } = await traceSample(dir, arm, () => runPetRoot('gap', seed, model, context, normal, limits));
    assert.ok(trace);
    const log = events(dir, trace);
    verifyPrompts(log, arm, context);
    const audit = petObservation('gap', result, log);
    assert.equal(audit.cross, true);
    assert.equal(audit.oldReceipts, true);
    assert.equal(audit.compressed, small);
    assert.equal(audit.otherReads, i % 2);
    assert.equal(audit.ledgerAndDetails, true);
    const registration = model.inputs.find(input => input.some(m => m.name === 'register_shipment'))!;
    assert.equal(registration.filter(m => m.name === 'register_shipment').length, 2);
    assert.ok(!registration.some(m => m.name === 'read_manifest'));
    assert.equal(petOutcome('gap', { ...result, finalText: detail }).ledgerAndDetails, false);
    assert.equal(petOutcome('gap', { ...result, effects: result.effects.concat(result.effects[0]) }).ledgerAndDetails, false);
  })));
  assert.equal(study.getStore(), undefined);
});
