import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import type { Event } from './recheck-audit';
import './recheck-hooks';

const { runRecheck } = await import('./recheck');
const { productionArms } = await import('./recheck-prompts');
const { recheckFixture } = await import('./recheck-fixture');
const { auditInput, failedResponse } = await import('./recheck-audit');
const { traceSample } = await import('./trace');
const { Script, call, complete } = await import('../queue-root-fixture');

test('paired decision starts after two identical real handoffs, including the original private evidence', async t => {
  const seed = 'paired-5';
  const f = recheckFixture('sources', seed);
  for (const { shipment } of f.task.active) await f.task.tools[1].invoke({ shipment });
  const answer = f.secondDelivery();
  const original = f.task.active[2].seal;
  const dir = mkdtempSync(join(tmpdir(), 'recheck-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const digests = await Promise.all((['A', 'B', 'C', 'D'] as const).map(async arm => {
    const supervisor = new Script([
      ids => call('delegate_capability', { item: ids.general }),
      complete('general'), new AIMessage(answer),
    ]);
    // Reuse a fact from private history. This test intentionally issues no
    // extra tool request after setup, and the real grading must allow that.
    const worker = new Script([new AIMessage(original), new AIMessage(answer)]);
    const { result, trace } = await traceSample(dir, arm, () => runRecheck(arm, 'gap', seed, supervisor, worker));
    assert.ok(result.passed);
    assert.equal(result.thresholds.length, 2);
    assert.equal(result.reads, 11);
    assert.equal(result.executions.length, 3);
    assert.equal(result.effects.length, 3);
    assert.equal(new Set(Object.values(result.owners)).size, 2);
    assert.ok(!supervisor.inputs[0].some(m => m.text.includes(original)));
    assert.ok(worker.inputs[0].some(m => m.text.includes(original)));
    assert.ok(worker.inputs[1].some(m => m.text === original));
    assert.ok(supervisor.inputs[1].some(m => m.text.includes(original)));
    const events = readFileSync(join(dir, trace!), 'utf8').trim().split('\n').map(s => JSON.parse(s));
    return auditInput(events, arm, original, 'gap').digest;
  }));
  assert.equal(new Set(digests).size, 1);
});

test('production comparison keeps identical deliveries without the experimental hint on either side', async t => {
  const seed = 'native-0';
  const dir = mkdtempSync(join(tmpdir(), 'recheck-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const digests = await Promise.all((['A', 'D'] as const).map(async arm => {
    const supervisor = new Script([new AIMessage('done')]);
    const { result, trace } = await traceSample(dir, arm, () =>
      runRecheck(productionArms[arm], 'plain', seed, supervisor));
    assert.equal(result.executions.length, 2);
    const events = readFileSync(join(dir, trace!), 'utf8').trim().split('\n').map(s => JSON.parse(s));
    const audit = () => auditInput(events, arm, result.lastSeal, 'plain', true);
    const { firstSeq, digest } = audit();
    const request: Event = events.find(e => e.seq === firstSeq);
    const receipt = request.messages!.find(m => m.name === 'delegate_capability')!;
    const payload = JSON.parse(receipt.content);
    assert.ok(!Object.hasOwn(payload, 'delivery'));
    payload.delivery = { id: payload.message_id };
    receipt.content = JSON.stringify(payload);
    assert.throws(audit, /Unexpected delivery.id/);
    return digest;
  }));
  assert.equal(new Set(digests).size, 1);
});

test('an invalid Supervisor call is a failed trial with its real writes and no invented final answer', async t => {
  const seed = 'malformed-0';
  const dir = mkdtempSync(join(tmpdir(), 'recheck-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const supervisor = new Script([new AIMessage({ content: '',
    invalid_tool_calls: [{ name: 'update_plan', args: '{', error: 'Malformed args.' }] })]);
  await assert.rejects(traceSample(dir, seed, () => runRecheck('C', 'plain', seed, supervisor)));
  const folder = join(dir, 'traces');
  const events = readFileSync(join(folder, readdirSync(folder)[0]), 'utf8').trim().split('\n').map(s => JSON.parse(s));
  const failed = await failedResponse(events, 'plain', seed);
  assert.equal(failed.effects.length, 3);
  assert.equal(failed.executions.length, 2);
  assert.ok(!failed.passed && !failed.finalText);
});
