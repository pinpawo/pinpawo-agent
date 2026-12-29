import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import './eval';
import { comparisonText } from '../delegation-receipt';
const { Script, call } = await import('../queue-root-fixture');
const { fixture, sourceCoverage } = await import('./fixture');
const { probeCarry } = await import('./carry-replay');
const { traceSample } = await import('./trace');
const { factPrompts } = await import('./prompts');
const { plainArms, scopeArms } = await import('./plain-arms');
const { replaySetup } = await import('./continuity');

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'worker-trace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function events(file: string) {
  return readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

test('a new question may use existing sources and independently require a new proof after two cuts', async t => {
  const seed = 'scope-sources';
  const task = fixture('multi', seed);
  const details = [];
  for (const { shipment, seal, page } of task.active) {
    await task.tools[1].invoke({ shipment });
    details.push([shipment, seal, task.score('').effects.at(-1)!.receipt, task.cursors[page]].join(' '));
  }
  const answer = details.join('\n');
  const coverage = (text: string) => sourceCoverage(task, task.score('').effects, text);
  assert.equal(coverage(answer), 3);
  assert.equal(coverage(answer + '\n' + task.active[0].shipment + ' ' + task.cursors.join(' ')), 3);
  assert.equal(coverage(answer.replace(task.cursors[5], task.cursors[0])), 2);
  assert.equal(coverage(details.map(x => x.split(' ATT-')[0]).join('\n') + '\n' + task.cursors.join(' ')), 0);
  const dir = scratch(t);
  const [base, framed] = scopeArms().filter(a => a.arm === 'H' || a.arm === 'J');
  const shared = { arm: 'F', twoCuts: true, askSources: true } as const;
  for (const page of [undefined, 6, 11] as const) {
    const proof = page && task.reviseEvidence('implicit', page).required[0];
    const setup = { ...shared, revision: page ? 'implicit' as const : undefined, proofPage: page };
    const first = new Script(Array.from({ length: 5 }, () => new AIMessage(answer)));
    const sample = seed + '-' + page;
    const { result, trace } = await traceSample(dir, sample, () =>
      probeCarry(seed, 'done', base.policy, first, {}, 13000, base.template, { ...setup, taskContext: base.context }));
    assert.equal(result.passed, !proof);
    assert.equal(result.nextWrites, 0);
    assert.equal(result.nextReads, 10);
    assert.equal(result.evidence?.page, page);
    const setupSummary = replaySetup(join(dir, trace!), sample, 4);
    const live = new Script([
      call('read_manifest', { cursor: task.cursors[(page ?? 1) - 1] }),
      new AIMessage(proof ? answer + '\n' + proof : answer),
    ]);
    const second = await probeCarry(seed, 'done', framed.policy, live, {}, 13000, framed.template,
      { ...setup, taskContext: framed.context, setupSummary });
    assert.deepEqual(result.visits.slice(-10), [1, 2, 3, 4, 5, 7, 8, 9, 10, 1]);
    assert.ok(second.passed);
    assert.equal(second.nextReads, 11);
    assert.equal(second.nextWrites, 0);
    if (proof) {
      assert.ok(![...setupSummary.inputs.flat(), ...live.inputs[0]].some(m => m.text.includes(proof)));
      assert.ok(live.inputs[1].some(m => m.text.includes(proof)));
    }
  }
});

test('follow-up branches from the completed history without inheriting any autonomous recheck', async t => {
  const dir = scratch(t);
  const seed = 'scope-branch';
  const { template, policy, context } = scopeArms().find(a => a.arm === 'G')!;
  const setup = { arm: 'F', taskContext: context } as const;
  const task = fixture('multi', seed);
  const prior = new Script([new AIMessage('first'), new AIMessage('refreshed'),
    call('read_manifest', { cursor: task.cursors[5] }), new AIMessage('previous answer')]);
  const { trace } = await traceSample(dir, seed, () =>
    probeCarry(seed, 'done', policy, prior, {}, 13000, template, setup));
  const { required } = task.reviseEvidence('implicit');
  for (const revision of [undefined, 'implicit'] as const) {
    const setupSummary = replaySetup(join(dir, trace!), seed, 2);
    const model = new Script([new AIMessage('independent answer')]);
    const row = await probeCarry(seed, 'done', policy, model, {}, 13000, template,
      { ...setup, askSources: true, revision, setupSummary });
    assert.equal(row.nextReads, 0);
    assert.equal(row.nextWrites, 0);
    assert.equal(row.initialWrites, 3);
    assert.equal(setupSummary.inputs.length, 2);
    assert.equal(model.inputs.length, 1);
    assert.ok(!model.inputs[0].some(m => m.type === 'tool' || m.text.includes(required[0])));
    assert.notEqual(row.answer, 'previous answer');
  }
});

for (const revision of ['implicit', 'correction'] as const) {
  test(`frozen setup leaves ${revision} unresolved across two cuts and later compresses only this Worker's results`, async t => {
    const dir = scratch(t);
    const seed = 'continuity-' + revision;
    const task = fixture('multi', seed);
    const { required, page } = task.reviseEvidence(revision);
    const [base, framed] = plainArms(false, true).slice(revision === 'implicit' ? 0 : 2);
    const setup = { arm: 'F', twoCuts: true, revision } as const;
    const source = new Script(['prior', 'refresh', 'first', 'second', 'private answer'].map(s => new AIMessage(s)));
    const { trace } = await traceSample(dir, seed, () =>
      probeCarry(seed, 'partial', base.policy, source, {}, 13000, base.template, setup));
    const file = join(dir, trace!);
    const replay = replaySetup(file, seed, 4);
    const read = call('read_manifest', { cursor: task.cursors[page - 1] });
    read.usage_metadata = { input_tokens: 11200, output_tokens: 10, total_tokens: 11210 };
    const live = new Script([read, new AIMessage(required.join(' ')), new AIMessage('own answer')]);
    const result = await probeCarry(seed, 'partial', framed.policy, live, {}, 13000, framed.template,
      { ...setup, setupSummary: replay, taskContext: framed.context });
    const [before, summary, after] = live.inputs;
    assert.equal(replay.inputs.length, 4);
    assert.equal(result.cuts, 4);
    assert.equal(result.answer, 'own answer');
    assert.equal(before.length, source.inputs[4].length + 1);
    const withoutNote = before.filter(m => m.text !== framed.context);
    assert.deepEqual(withoutNote.map(m => [m.type, comparisonText(m)]),
      source.inputs[4].map(m => [m.type, comparisonText(m)]));
    assert.deepEqual(after.slice(0, -1).map(m => m.text), before.slice(0, -1).map(m => m.text));
    for (const token of required) {
      assert.ok(![...replay.inputs.flat(), ...before].some(m => m.text.includes(token)));
      assert.ok(summary[0].text.includes(token) && after.at(-1)!.text.includes(token));
    }
    assert.ok(!summary[0].text.includes(framed.context!));
    assert.throws(() => replaySetup(file, seed, 2));
    assert.throws(() => replaySetup(file, seed + '-other', 4));
  });
}

test('concurrent samples trace actual summary and Worker inputs, matching batched calls to tool results', async t => {
  const dir = scratch(t);
  await Promise.all(['one', 'two'].map(async seed => {
    const task = fixture('multi', seed);
    const register = (i: number) => call('register_shipment', { shipment: task.active[i].shipment });
    const batch = register(0);
    batch.tool_calls!.push(...register(1).tool_calls!);
    const model = new Script([
      new AIMessage(seed),
      ...task.cursors.slice(1).map(cursor => call('read_manifest', { cursor })),
      new AIMessage('second-' + seed), batch, new AIMessage('done'),
    ]);
    const { result, trace } = await traceSample(dir, seed,
      () => probeCarry(seed, 'done', 'tail', model, {}, 13000));
    assert.ok(trace);
    const file = join(dir, trace);
    assert.equal(statSync(file).mode & 0o077, 0);
    const rows = events(file);
    assert.deepEqual(rows.map(r => r.seq), rows.map((_, i) => i + 1));
    assert.equal(rows.at(-1).event, 'sample.end');
    const commands = rows.filter(r => r.event === 'tool.end' && r.output.type === 'command');
    assert.ok(commands.length > 0);
    assert.ok(commands.every(r => !('update' in r.output)));
    const starts = rows.filter(r => r.event === 'model.start' && r.role !== 'root');
    assert.deepEqual(starts.map(r => r.messages.map((m: { content: unknown }) => m.content)),
      model.inputs.map(ms => ms.map(m => m.content)));
    assert.deepEqual(starts.filter(r => r.role === 'summary').map(r => r.turn), [1, 2]);
    const decision = rows.find(r => r.event === 'model.end' && r.responses[0].tool_calls?.length === 2);
    const view = starts.find(r => r.id === decision.id);
    assert.equal(view.role, 'worker');
    assert.equal(view.turn, 2);
    assert.equal(view.messages[0].type, 'system');
    assert.ok(view.messages.some((m: { content: string }) => m.content === result.summary));
    assert.equal(result.duplicates.length, 2);
    for (const c of decision.responses[0].tool_calls) {
      const op = rows.find(r => r.event === 'tool.start' && r.toolCallId === c.id);
      assert.deepEqual(JSON.parse(op.input), c.args);
      const end = rows.find(r => r.event === 'tool.end' && r.id === op.id);
      const receipt = result.effects.filter(e => e.shipment === c.args.shipment).at(-1)!.receipt;
      assert.ok(end.output.content.includes(receipt));
      assert.ok(view.seq < decision.seq && decision.seq < op.seq && op.seq < end.seq);
    }
  }));
});

test('a failed sample retains its partial trace and a retry gets a separate file', async t => {
  const dir = scratch(t);
  const err = new Error('failed sample');
  await assert.rejects(traceSample(dir, 'retry', async () => { throw err; }), err);
  const files = join(dir, 'traces');
  const first = readdirSync(files)[0];
  const { result } = await traceSample(dir, 'retry', async () => 1);
  assert.equal(result, 1);
  assert.equal(readdirSync(files).length, 2);
  assert.equal(events(join(files, first)).at(-1).event, 'sample.error');
});

test('a call described in an F recap stays text across two cuts and produces no registration', async t => {
  const dir = scratch(t);
  const seed = 'recap-provenance';
  const shipment = fixture('multi', seed).active[2].shipment;
  const write = call('register_shipment', { shipment });
  const description = JSON.stringify([{ ...write.tool_calls![0], id: 'in-summary-only' }]);
  const model = new Script([
    new AIMessage('prior'), new AIMessage(description), new AIMessage('recap'),
    write, new AIMessage('done'),
  ]);
  const { result, trace } = await traceSample(dir, seed, () =>
    probeCarry(seed, 'partial', 'tail', model, {}, 13000, factPrompts.direct,
      { arm: 'F', twoCuts: true, askAttribution: true }));
  assert.ok(trace);
  const rows = events(join(dir, trace));
  const summaries = rows.filter(e => e.event === 'model.start' && e.turn === 2 && e.role === 'summary');
  assert.equal(summaries.length, 2);
  const described = rows.find(e => e.event === 'model.end' && e.id === summaries[0].id).responses[0];
  assert.equal(described.content, description);
  assert.deepEqual(described.tool_calls, []);
  assert.ok(summaries[1].messages[0].content.includes(description));
  const writes = rows.filter(e => e.event === 'tool.start' && e.turn === 2 && e.name === 'register_shipment');
  assert.deepEqual(writes.map(e => e.toolCallId), [write.tool_calls![0].id]);
  assert.equal(result.nextWrites, 1);
  assert.equal(result.duplicates.length, 0);
  assert.equal(result.missing.length, 0);
});

test('local tracing failure does not retry or skip a sample', async t => {
  t.mock.method(console, 'warn', () => {});
  let count = 0;
  const file = new URL(import.meta.url).pathname;
  const run = await traceSample(file, 'no-directory', async () => ++count);
  assert.equal(run.trace, undefined);
  assert.equal(run.result, 1);
  assert.equal(count, 1);
});
