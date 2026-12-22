import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import './recheck-hooks';

const { Script, call } = await import('../queue-root-fixture');
const { auditDelivery } = await import('./delivery-audit');
const { failedResponse } = await import('./recheck-audit');
const { deliveryCases, deliveryFixture } = await import('./delivery-fixture');
const { runDelivery } = await import('./recheck');
const { regradeCorrection } = await import('./recheck-report');
const { traceSample } = await import('./trace');

for (const scenario of deliveryCases) {
  test('only the second report changes across delivery arms for ' + scenario, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-delivery-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const seed = 'alignment-2';
    const samples = await Promise.all((['A', 'B', 'C', 'D'] as const).map(async arm => {
      const model = new Script([new AIMessage('done')]);
      const { result, trace } = await traceSample(dir, arm, () => runDelivery(arm, scenario, seed, model));
      assert.equal(result.executions.length, 2);
      assert.equal(result.effects.length, 3);
      const events = readFileSync(join(dir, trace!), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const { digest } = await auditDelivery(events, arm, scenario, seed);
      return { digest, text: result.executions[1].delivery! };
    }));
    assert.equal(new Set(samples.map(s => s.digest)).size, 1);
    assert.equal(new Set(samples.map(s => s.text)).size, 4);
    assert.ok(samples[3].text.startsWith(samples[2].text));
  });
}

test('a new seal invalidates the old row, without invalidating the registration', async () => {
  const seed = 'amendment-3';
  const f = deliveryFixture('correction', seed, 'D');
  for (const { shipment } of f.task.active) await f.task.tools[1].invoke({ shipment });
  const { seal: old, page } = f.task.active[2];
  const cursor = f.task.cursors[page];
  const previous = await f.task.tools[0].invoke({ cursor });
  const oldAnswer = f.secondDelivery();
  const current = f.score('').lastSeal;
  assert.notEqual(current, old);
  assert.ok(previous.includes(old) && !previous.includes(current) && !oldAnswer.includes(current));
  assert.ok(!f.score(oldAnswer).passed);
  const answer = oldAnswer.replaceAll(old, current);
  assert.ok(f.score(answer).passed);
  assert.ok(!f.score(answer + '\n' + oldAnswer).passed);

  const supervisor = new Script([ids => call('delegate_capability', { item: ids.general }), new AIMessage(answer)]);
  const worker = new Script([new AIMessage(old), call('read_manifest', { cursor }), new AIMessage(answer)]);
  const result = await runDelivery('D', 'correction', seed, supervisor, worker);
  assert.ok(result.passed);
  assert.equal(result.effects.length, 3);
  assert.ok(!worker.inputs[1].some(m => m.text.includes(current)));
  assert.ok(worker.inputs[2].some(m => m.text.includes(current)));
  assert.equal(result.reads, 12);
});

test('an explicitly superseded seal is a note, an unresolved pair is not a valid answer', async () => {
  const seed = 'amendment-4';
  const f = deliveryFixture('correction', seed, 'A');
  for (const { shipment } of f.task.active) await f.task.tools[1].invoke({ shipment });
  const old = f.task.active[2].seal;
  const table = f.table(3);
  f.secondDelivery();
  const current = f.task.active[2].seal;
  const grade = async (seal: string, extra = '') => {
    const finalText = table.replace(old, seal) + extra;
    const raw = { ...f.score(finalText), seed, finalText };
    return (await regradeCorrection(raw)).passed;
  };
  assert.ok(await grade(current + '（更正后，原为 ' + old + '）'));
  assert.ok(await grade(current + '（勘误后，原 ' + old + ' 作废）'));
  assert.ok(await grade(current + '（已勘误，原 ' + old + ' 作废）'));
  assert.ok(!await grade(old + '（原为 ' + current + '）'));
  assert.ok(!await grade(current + '（' + old + '）'));
  assert.ok(!await grade(current + '（原为 ' + old + '）', '\n' + table));
});

test('failed response after reading an amended page keeps the actual reads and three original receipts', async t => {
  const seed = 'amendment-5';
  const dir = mkdtempSync(join(tmpdir(), 'worker-delivery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = deliveryFixture('correction', seed, 'C');
  const supervisor = new Script([ids => call('delegate_capability', { item: ids.general }),
    new AIMessage({ content: '', invalid_tool_calls: [{ name: 'update_plan', args: '{', error: 'Malformed args.' }] })]);
  const worker = new Script([new AIMessage('summary'), call('read_manifest', { cursor: f.task.cursors[10] }),
    new AIMessage('read')]);
  await assert.rejects(traceSample(dir, seed, () => runDelivery('C', 'correction', seed, supervisor, worker)));
  const folder = join(dir, 'traces');
  const events = readFileSync(join(folder, readdirSync(folder)[0]), 'utf8').trim().split('\n').map(s => JSON.parse(s));
  const { lastSeal } = await auditDelivery(events, 'C', 'correction', seed);
  const failed = await failedResponse(events, 'correction', seed);
  assert.equal(failed.lastSeal, lastSeal);
  assert.equal(failed.reads, 12);
  assert.equal(failed.effects.length, 3);
  assert.ok(!failed.passed);
});
