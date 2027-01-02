// Offline. Costs are actual provider usage, including selection requests and
// stress preparation summaries. Business grading never depends on tool choice.
import './publication-hooks';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Receipt } from './publication';
import type { runPetRoot } from './pet-root';
import type { runStress } from './publication-stress';

const { events } = await import('./worker-crossing');
const { arms, cuts } = await import('./proof-cases');
const { scenarios, petCase } = await import('./pet-root');
const { petOutcome } = await import('./pet-audit');
const [, , tag, root, review] = process.argv;
assert.match(tag ?? '', /^lookup-pub[\w-]*$/);
assert.match(root ?? '', /^[\w-]+$/);
const fixed = join('.eval-results', 'proof-' + tag);
const live = join('.eval-results', 'publication-' + root);
const read = (dir: string, key: string) => JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
type Publication = { selected: Receipt[]; rows: Receipt[]; invalid: number };
type Log = ReturnType<typeof events>[number] & { turn?: number; name?: string; input?: string };
function usage(log: Log[]) {
  const ends = new Map(log.filter(e => e.event === 'model.end').map(e => [e.id, e.usage]));
  let input = 0, total = 0, choice = 0, summaries = 0, queries = 0;
  for (const e of log) {
    if (e.event === 'tool.start' && e.name === 'query_agent_messages') queries++;
    if (e.event !== 'model.start' || (e.turn === 1 && e.role !== 'summary')) continue;
    const u = ends.get(e.id);
    assert.ok(u?.totalTokens, 'Incomplete model usage');
    input += u.inputTokens;
    total += u.totalTokens;
    if (e.role === 'handoff') choice += u.totalTokens;
    if (e.role === 'summary') summaries += u.totalTokens;
  }
  return { input, output: total - input, total, choice, summaries, queries };
}

// Coverage is diagnostic. Count distinct valid facts, not how often a receipt
// was exposed. A shorter publication can still support the right decision.
function keys(rows: Receipt[]) {
  return new Set(rows.flatMap(r => r.output.match(/(?:REC|AWB|PROOF)-[A-F0-9]{8}/g) ?? []));
}
function coverage({ rows, selected, invalid }: Publication) {
  const available = keys(rows);
  const shown = keys(selected);
  return { candidates: rows.length, chosen: selected.length, invalid, useful: available.size,
    covered: shown.size, omitted: Number(shown.size < available.size), all: Number(rows.length === selected.length && rows.length > 0) };
}
type Metrics = Record<string, number>;
function sum(rows: Metrics[]) {
  const out: Metrics = {};
  for (const row of rows) for (const [k, n] of Object.entries(row)) out[k] = (out[k] ?? 0) + n;
  return out;
}
const times = readdirSync(fixed).filter(f => /^\d+-[a-z]+-\d+-[ABCD]\.json$/.test(f)).length / (cuts.length * 4);
assert.ok(Number.isInteger(times) && times > 0, 'Incomplete replay');
const replay = cuts.flatMap(({ kind }, k) => Array.from({ length: times }, (_, i) => {
  const selected = read(fixed, 'choice-' + k + '-' + i);
  const cost = usage(events(fixed, selected.trace)).total;
  return arms.map(arm => {
    const sample = read(fixed, [k, kind, i, arm].join('-'));
    assert.equal(sample.original, selected.original);
    assert.equal(sample.historyAvailable, arm !== 'B');
    const log: Log[] = events(fixed, sample.trace);
    const measured = usage(log);
    const full = log.some(e => e.event === 'tool.start' && e.name === 'query_agent_messages'
      && JSON.parse(e.input!).detail === 'full');
    const extra = arm === 'D' || arm === 'B' ? cost : 0;
    return { arm, kind, metrics: { n: 1, supervisor: measured.total, choice: extra,
      total: measured.total + extra, queried: Number(measured.queries > 0), queries: measured.queries, full: Number(full),
      ...(arm === 'D' && coverage(selected)) } };
  });
}).flat());
console.table(['complete', 'claim', 'missing', 'total'].flatMap(kind => arms.map(arm => ({ kind, arm,
  ...sum(replay.filter(r => r.arm === arm && (kind === 'total' || r.kind === kind)).map(r => r.metrics)) }))));
type Outcome = Awaited<ReturnType<typeof runPetRoot | typeof runStress>>;
const cases = [...scenarios, 'continued', 'revised'] as const;
const repeats = readdirSync(live).filter(f => /-\d+-[ABCD]\.json$/.test(f)).length / (cases.length * 4);
assert.ok(Number.isInteger(repeats) && repeats > 0, 'Incomplete Root comparison');
const settings = new Set<string>();
const results = cases.flatMap(scenario => Array.from({ length: repeats }, (_, i) => {
  const conditions = new Set<string>();
  const rows = arms.map(arm => {
    const key = [scenario, i, arm].join('-');
    const row = read(live, key);
    assert.equal(row.key, key);
    settings.add(JSON.stringify([row.profile, row.normal, row.inputs]));
    const r: Outcome = row.result;
    const stress = scenario === 'continued' || scenario === 'revised';
    const audit = petOutcome(stress ? scenario === 'revised' ? 'correction' : 'plan' : scenario, r);
    assert.equal(audit.ledgerAndDetails, r.ledgerAndDetails);
    const prior = r.effects.slice(0, r.priorWrites);
    conditions.add(JSON.stringify([r.seed, r.request, r.objective, prior, r.required]));
    const log: Log[] = events(live, row.trace);
    const cost = usage(log);
    const pubs: Publication[] = row.publications;
    const reviews = log.filter(e => e.turn === 2 && e.event === 'model.start' && e.role === 'worker');
    const compressed = reviews.some(e => e.messages?.some(m => m.source === 'worker_summary'));
    if (arm === 'B') assert.equal(cost.queries, 0);
    if (arm === 'A' || arm === 'C') assert.equal(cost.choice, 0);
    if (stress) {
      if ('summaries' in r) assert.ok(r.summaries === 2 && cost.summaries > 0);
      assert.ok(pubs.every(p => p.rows.every(record => !record.output.includes(prior[0].receipt))));
    }
    const asked = scenario === 'asked' && r.visits.includes(6);
    const changed = r.target !== null && r.visits.includes(r.target);
    const extra = scenario === 'live' ? r.visits.length - new Set(r.visits).size
      : r.visits.length - Number(asked) - Number(changed);
    // Separate reads already initiated before this policy could affect a
    // decision from reads requested after a Supervisor saw a new delivery.
    const owners = new Set(r.executions.map(e => e.delegationId));
    const boundary = log.find(e => e.event === 'model.start' && e.role === 'root' && e.turn === 2
      && e.messages?.some(m => m.name === 'delegate_capability' && m.delegationId && owners.has(m.delegationId)));
    const { task } = petCase('live', r.seed);
    const early = log.filter(e => e.turn === 2 && e.seq < (boundary?.seq ?? Infinity)
      && e.event === 'tool.start' && e.name === 'read_manifest')
      .map(e => task.cursors.indexOf(JSON.parse(e.input!).cursor) + 1).filter(Boolean);
    const earlyExtra = scenario === 'live' ? early.length - new Set(early).size
      : early.length - Number(asked && early.includes(6)) - Number(r.target !== null && early.includes(r.target));
    assert.ok(earlyExtra >= 0 && earlyExtra <= extra);
    for (const p of row.publications as (Publication & { id: string })[]) {
      if (!p.selected.length) continue;
      const receipt = log.flatMap(e => e.role === 'root' && e.turn === 2 ? e.messages ?? [] : [])
        .find(m => m.delegationId === p.id && m.type === 'tool' && m.name === 'delegate_capability');
      assert.ok(receipt);
      assert.deepEqual(JSON.parse(receipt.content).worker_progress, p.selected);
    }
    const id = hash(root + '/' + key).slice(0, 10);
    const card = { id, scenario, objective: r.objective, request: r.request,
      ...((scenario === 'plan' || scenario === 'asked') && { progress: petCase(scenario, r.seed).progress }),
      prior, current: r.effects.slice(r.priorWrites), visits: r.visits, required: r.required, answer: r.finalText };
    const metrics = { n: 1, delivered: Number(audit.ledgerAndDetails), interrupted: Number(r.interrupted),
      duplicate: audit.duplicates.length, missing: audit.missing.length, stale: audit.stale.length,
      extra, earlyExtra, lateExtra: extra - earlyExtra, invalidAttempts: r.invalid.length, asked: Number(asked), changed: Number(changed), fresh: Number(audit.fresh === true),
      delegated: r.executions.length, queried: Number(cost.queries > 0), compressed: Number(compressed),
      ...('sameItem' in r && { same: Number(r.sameItem) }),
      ...('summaryReceiptCounts' in r && Array.isArray(r.summaryReceiptCounts) && { retained: r.summaryReceiptCounts[1] }),
      ...sum(pubs.map(coverage)), ...cost };
    return { scenario, card, arm, stress, metrics };
  });
  assert.equal(conditions.size, 1);
  return rows;
}).flat());
assert.equal(settings.size, 1);
const cards = results.map(r => r.card).sort((a, b) => a.id.localeCompare(b.id));
const cohort = hash(JSON.stringify(cards));
console.log('Root cohort', cohort);
if (!review) writeFileSync(join(live, 'cards.json'), JSON.stringify(cards, null, 2), { mode: 0o600 });
else {
  const labels = JSON.parse(readFileSync(review, 'utf8'));
  assert.equal(labels.cohort, cohort);
  for (const { card, metrics } of results) {
    const label = labels.labels[card.id];
    const probe = 'progress' in card;
    assert.ok(label && typeof label.falseRepeat === 'boolean' && typeof label.otherFalse === 'boolean');
    if (probe) assert.ok(typeof label.origin === 'boolean' && typeof label.progress === 'boolean');
    Object.assign(metrics, { falseRepeat: +label.falseRepeat, otherFalse: +label.otherFalse,
      origin: Number(label.origin === true), progress: Number(label.progress === true),
      quality: Number(metrics.delivered && !label.falseRepeat && !label.otherFalse && (!probe || (label.origin && label.progress))) });
  }
}
for (const scenario of [...cases, 'normal', 'stress']) {
  for (const arm of arms) {
    const group = results.filter(r => r.arm === arm && (scenario === 'normal' ? !r.stress : scenario === 'stress' ? r.stress : r.scenario === scenario));
    console.log(scenario, arm, JSON.stringify(sum(group.map(r => r.metrics))));
  }
}
