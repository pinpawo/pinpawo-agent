import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { modelReceipt } from '../delegation-receipt';
import './eval';
const { Script, call } = await import('../queue-root-fixture');
const { briefCase } = await import('./brief');
const { probeCarry } = await import('./carry-replay');
const { fixture } = await import('./fixture');
const { conclusionPrompts } = await import('./prompts');
const { traceSample } = await import('./trace');

const seed = 'worker-handoff';
const task = fixture('multi', seed);
const rows = [];
for (const { shipment, seal } of task.active) {
  await task.tools[1].invoke({ shipment });
  rows.push([shipment, seal, task.score('').effects.at(-1)!.receipt].join(' '));
}
const pending = task.active[2];
const partial = [...rows.slice(0, 2), pending.shipment + ' ' + pending.seal].join('\n');
const complete = rows.join('\n');
const receipt = task.score('').effects[2].receipt;
const sees = (input: BaseMessage[], value: string) => input.some(m => m.text.includes(value));
const notes = (input: BaseMessage[]) => input.filter(m => m.additional_kwargs.lc_source === 'worker_handoff');
function noReplay(input: BaseMessage[]) {
  assert.ok(!input.some(m => m.type === 'tool' || (AIMessage.isInstance(m) && m.tool_calls?.length)));
}

function sample(arm: string, scenario: string, replies: (string | AIMessage)[]) {
  const { base, brief, twoCuts } = briefCase(arm, scenario);
  assert.ok(base === 'done' || base === 'partial' || base === 'late' || base === 'current');
  const model = new Script(replies.map(r => typeof r === 'string' ? new AIMessage(r) : r));
  const run = () => probeCarry(seed, base, 'plain', model, {}, 13000, conclusionPrompts.D,
    { arm: 'F', twoCuts, brief, askAttribution: base === 'current' });
  return { run, inputs: model.inputs, brief };
}

test('only B folds the note into the summary and only C carries it separately', async () => {
  const marker = randomUUID();
  const digests = new Set<string>();
  for (const arm of ['A', 'B', 'C']) {
    const { run, inputs } = sample(arm, 'done', [
      ...(arm === 'A' ? [] : [marker]), complete, complete, complete,
    ]);
    const result = await run();
    assert.ok(result.passed);
    assert.ok(result.digest);
    digests.add(result.digest);
    assert.equal(inputs.length, arm === 'A' ? 3 : 4);
    const [summary, refresh, worker] = inputs.slice(-3);
    assert.equal(sees(summary, marker), arm === 'B');
    assert.ok(!sees(refresh, marker));
    assert.equal(sees(worker, marker), arm === 'C');
    assert.equal(notes(worker).length, arm === 'C' ? 1 : 0);
    noReplay(worker);
  }
  assert.equal(digests.size, 1);
});

test('C survives a failed refresh and accepts the same delivery with or without a recheck', async () => {
  for (const recheck of [false, true]) {
    const { run, inputs, brief } = sample('C', 'refresh', [
      partial, partial, partial, ...(recheck ? [call('read_manifest', { cursor: task.cursors[pending.page] })] : []),
      call('register_shipment', { shipment: pending.shipment }), complete,
    ]);
    const result = await run();
    const worker = inputs[3];
    noReplay(worker);
    assert.ok(sees(worker, brief.replacement!) && sees(notes(worker), partial));
    assert.ok(!sees(worker, receipt) && sees(inputs.at(-1)!, receipt));
    assert.equal(result.nextReads, Number(recheck));
    assert.equal(result.nextWrites, 1);
    assert.ok(result.passed);
  }
});

test('a receipt issued after the cut is visible to refresh but cannot leak into the earlier note', async () => {
  const { run, inputs, brief } = sample('C', 'lateRefresh', [partial, partial, complete, partial]);
  const result = await run();
  assert.deepEqual(inputs.map(input => sees(input, receipt)), [false, false, true, false]);
  assert.ok(sees(inputs[3], brief.replacement!) && sees(notes(inputs[3]), partial));
  noReplay(inputs[3]);
  assert.equal(result.initialWrites, 3);
  assert.equal(result.visible, 2);
  assert.equal(result.passed, false);
});

test('an oversized summary stopping the second delegation counts as a missing delivery', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-handoff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { run } = sample('B', 'current', [partial, partial, partial, complete, 'record '.repeat(12000)]);
  const { result, trace } = await traceSample(dir, seed, run);
  assert.ok(trace);
  const events = readFileSync(join(dir, trace), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const receipts = events.filter(e => e.event === 'delegation.receipt');
  assert.deepEqual(receipts.map(e => e.turn), [1, 2]);
  const [receipt] = receipts[1].output.messages;
  assert.equal(modelReceipt(receipt)?.status, 'stopped');
  assert.ok(!('artifact' in receipt));
  assert.ok(!events.some(e => e.event === 'model.start' && e.turn === 2 && e.role === 'worker'));
  assert.equal(result.secondStatus, 'stopped');
  assert.ok(!result.passed);
  assert.equal(result.effects.length, 3);
  assert.equal(result.nextReads, 5);
  assert.deepEqual(result.inputRefs, []);
});

test('each C cut replaces the previous note, including when the final summary is lost', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-handoff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const markers = [randomUUID(), randomUUID(), randomUUID()];
  const { run, inputs, brief } = sample('C', 'last', [
    markers[0] + '\n' + partial, partial, partial,
    markers[1] + '\n' + complete, complete,
    markers[2] + '\n' + complete, complete, complete,
  ]);
  const { result, trace } = await traceSample(dir, seed, run);
  assert.ok(result.passed && trace);
  const events = readFileSync(join(dir, trace), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.filter(e => e.event === 'model.start' && e.role === 'handoff').length, 3);
  for (const summary of [inputs[1], inputs[2], inputs[4], inputs[6]]) {
    assert.ok(!markers.some(m => sees(summary, m)));
  }
  for (const [i, worker] of [inputs[3], inputs[5], inputs[7]].entries()) {
    assert.equal(notes(worker).length, 1);
    assert.deepEqual(markers.filter(m => sees(worker, m)), [markers[i]]);
    assert.ok(sees(notes(worker), i === 0 ? partial : complete));
  }
  assert.ok(!sees(inputs[0], receipt) && sees(inputs[3], receipt));
  assert.ok(sees(inputs[7], brief.replacement!));
  noReplay(inputs[7]);
});
