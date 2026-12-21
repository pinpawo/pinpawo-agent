// The ledger and delivered answer determine the score. All trace counts below
// are diagnostics, including whether the model ever needed a second summary.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { probeCarry } from './carry-replay';
import { factPrompts } from './prompts';

type Result = Awaited<ReturnType<typeof probeCarry>>;
type Message = { content: string; tool_calls?: { id: string; name: string; args: unknown }[] };
type Event = {
  seq: number; event: string; id: string; turn: number; role: string; sample: string;
  messages: Message[]; responses: Message[]; name: string; input: string; toolCallId: string; output: Message;
};
const [, , tag, repeat = '6'] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeat) && +repeat > 0);
const dir = join('.eval-results', 'worker-progress-' + tag);
const scenarios = ['partial', 'late', 'done'];
const settings = new Set<string>();
const histories = new Map<string, string>();
const prompt = createHash('sha256').update(factPrompts.direct).digest('hex');

function inspect(i: number, arm: string, scenario: string) {
  const key = [i, arm, scenario].join('-');
  const saved = JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
  const r: Result = saved.result;
  const prior = r.effects.slice(0, r.initialWrites);
  assert.deepEqual([saved.i, saved.arm, saved.scenario, r.scenario], [i, arm, scenario, scenario]);
  assert.ok(saved.profile && saved.model && r.digest && r.summary);
  assert.equal(saved.prompt, prompt);
  settings.add(JSON.stringify([saved.profile, saved.model, r.policy, r.window, saved.replayFrom]));
  if (saved.replayFrom) {
    assert.match(saved.replayFrom, /^[a-z0-9_-]+$/i);
    const original = join('.eval-results', 'worker-progress-' + saved.replayFrom, key + '.json');
    const source: Result = JSON.parse(readFileSync(original, 'utf8')).result;
    assert.equal(source.summary, r.summary);
    assert.equal(source.digest, r.digest);
    assert.deepEqual(source.effects.slice(0, source.initialWrites), prior);
  }
  const pair = i + '-' + scenario;
  const history = JSON.stringify([r.seed, r.firstStatus, r.digest, r.summary, prior]);
  assert.ok(!histories.has(pair) || histories.get(pair) === history, 'divergent history: ' + key);
  if (scenario === 'late') {
    assert.ok(histories.get(i + '-partial') === JSON.stringify([r.seed, r.firstStatus, r.digest, r.summary,
      prior.slice(0, 2)]), 'divergent pre-cut history: ' + key);
  }
  histories.set(pair, history);

  const rows: Event[] = readFileSync(join(dir, saved.trace), 'utf8').trim().split('\n').map(s => JSON.parse(s));
  assert.equal(rows[0].sample, key);
  assert.equal(rows.at(-1)?.event, 'sample.end');
  const ends = new Map(rows.filter(e => e.event.endsWith('.end')).map(e => [e.id, e]));
  const calls = rows.filter(e => e.event === 'model.start' && e.turn === 2);
  const workers = calls.filter(e => e.role === 'worker');
  const recaps = calls.filter(e => e.role === 'summary');
  const input = (e: Event) => e.messages.map(m => m.content).join('\n');
  const allPrior = (s: string) => prior.every(p => s.includes(p.receipt));
  const outputs = recaps.flatMap(e => {
    const text = ends.get(e.id)?.responses[0]?.content;
    return text ? [{ seq: e.seq, text }] : [];
  });
  // Seeing an identifier in a query is weaker evidence than the actual prior
  // summary. Neither implies that the Worker understood or trusted the result.
  const seen = outputs.filter(o => workers.some(w => w.seq > o.seq && input(w).includes(o.text)));
  const beforeFirst = recaps.filter(e => e.seq < workers[0]?.seq);
  const metrics = {
    samples: 1, passed: +r.passed, repeats: +!!r.duplicates.length, extra: r.duplicates.length,
    ledgerCorrect: +(!r.duplicates.length && !r.missing.length && !r.stale.length),
    missed: +!!r.missing.length, noDelivery: +(r.secondStatus !== 'returned'),
    interrupted: +(r.secondStatus === 'interrupted'), freeReads: r.nextReads - (saved.replayFrom ? 10 : 0),
    twoBeforeDecision: +(beforeFirst.length === 2),
    applied: r.cuts - 1, seen: seen.length, workers: workers.length,
    workerAllPrior: workers.filter(w => allPrior(input(w))).length,
    workerHistory: workers.filter(w => w.messages.some(m => m.content === r.summary)).length,
    recaps: recaps.length, exactHistory: recaps.filter(e => input(e).includes(r.summary)).length,
    inputAllPrior: recaps.filter(e => allPrior(input(e))).length,
    outputs: outputs.length, outputAllPrior: outputs.filter(o => allPrior(o.text)).length,
    latestAllPrior: +(!!outputs.length && allPrior(outputs[outputs.length - 1].text)),
    dupVisible: 0, dupAfterRecap: 0, unlinked: 0,
  };

  // Identify the actual write by its receipt, then the decision by tool call
  // ID. Multiple writes may originate in the same request or finish out of order.
  const writes = rows.filter(e => e.event === 'tool.start' && e.turn === 2 && e.name === 'register_shipment');
  for (const effect of r.effects.slice(r.initialWrites)) {
    const original = r.effects.find(e => e.shipment === effect.shipment)!;
    const tool = writes.find(e => ends.get(e.id)?.output.content.includes(effect.receipt));
    const request = tool && workers.find(w => w.seq < tool.seq && ends.get(w.id)?.responses.some(m =>
      m.tool_calls?.some(c => c.id === tool.toolCallId && c.name === tool.name)));
    if (!request || !tool) { metrics.unlinked++; continue; }
    assert.equal(JSON.parse(tool.input).shipment, effect.shipment);
    if (original === effect) continue;
    const visible = input(request).includes(original.receipt);
    const previous = seen.filter(o => o.seq < request.seq);
    metrics.dupVisible += +visible;
    metrics.dupAfterRecap += +!!previous.length;
    console.log('repeat', key, { request: request.seq, tool: tool.seq, visible, preceding: previous.map(o => o.seq) });
  }
  return { scenario, metrics };
}

for (const arm of ['A', 'B', 'C', 'D']) {
  const runs = scenarios.flatMap(s => Array.from({ length: +repeat }, (_, i) => inspect(i, arm, s)));
  assert.equal(settings.size, 1, 'inconsistent model, prompt or continuation settings');
  function report(group: string, selected: typeof runs) {
    const totals: Record<string, number> = {};
    for (const { metrics } of selected) {
      for (const [field, n] of Object.entries(metrics)) totals[field] = (totals[field] ?? 0) + n;
    }
    console.log(arm, group, JSON.stringify(totals));
  }
  report('all', runs);
  for (const s of scenarios) report(s, runs.filter(r => r.scenario === s));
  for (const n of [0, 1, 2]) report(n === 2 ? '2+ cuts' : n + ' cuts',
    runs.filter(r => Math.min(r.metrics.applied, 2) === n));
}
