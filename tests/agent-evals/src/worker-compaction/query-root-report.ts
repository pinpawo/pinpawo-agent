// Offline only. The first invocation writes blinded cards to the local run
// directory. Supply the reviewed cohort and labels to reproduce semantic scores.
import './query-root-hooks';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { runPetRoot } from './pet-root';

const { petHostContext } = await import('./pet-host');
const { petCase, scenarios } = await import('./pet-root');
const { verifyPrompts } = await import('./pet-prompts');
const { petObservation } = await import('./pet-audit');
const { events } = await import('./worker-crossing');
const context = await petHostContext();
const [, , tag, review] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
const dir = join('.eval-results', 'query-' + tag);
const arms = ['A', 'B'] as const;
const files = readdirSync(dir).filter(f => /-\d+-[AB]\.json$/.test(f));
const repeats = files.length / (arms.length * scenarios.length);
assert.ok(Number.isInteger(repeats) && repeats > 0, 'Incomplete Root comparison');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
type Event = ReturnType<typeof events>[number] & {
  turn?: number; name?: string; toolCallId?: string; input?: string;
  output?: { name?: string; status?: string; tool_call_id?: string; content: string };
};
const query = 'query_agent_messages';

function traceStats(log: Event[]) {
  // Turn 1 is scripted setup. Never charge the same usage twice when a tool
  // result reappears in subsequent requests.
  const starts = log.filter(e => e.turn === 2 && e.event === 'model.start');
  const replies = new Map(log.filter(e => e.event === 'model.end').map(e => [e.id, e]));
  const supervisor = (e: Event) => e.messages?.some(m => m.id?.startsWith('supervisor-context:'));
  const tokens = { entry: 0, supervisor: 0, worker: 0, summary: 0 };
  let input = 0, output = 0, proposed = 0, unavailable = 0;
  for (const e of starts) {
    const role = e.role === 'root' ? supervisor(e) ? 'supervisor' : 'entry' : e.role;
    assert.ok(role === 'entry' || role === 'supervisor' || role === 'worker' || role === 'summary');
    const reply = replies.get(e.id);
    if (role === 'supervisor') proposed += reply?.responses?.[0].tool_calls?.filter(c => c.name === query).length ?? 0;
    const u = reply?.usage;
    if (!u) { unavailable++; continue; }
    assert.ok('outputTokens' in u && typeof u.outputTokens === 'number');
    assert.equal(u.inputTokens + u.outputTokens, u.totalTokens);
    tokens[role] += u.totalTokens;
    input += u.inputTokens;
    output += u.outputTokens;
  }
  const tools = log.filter(e => e.turn === 2 && e.event === 'tool.start');
  const calls = tools.filter(e => e.name === query);
  let full = 0, visible = 0, empty = 0, hit = 0;
  for (const call of calls) {
    if (JSON.parse(call.input!).detail === 'full') full++;
    const end = log.find(e => e.event === 'tool.end' && e.id === call.id);
    if (!end?.output || end.output.status === 'error') continue;
    const result = end.output;
    assert.ok(result.tool_call_id && result.name === query);
    const records = JSON.parse(result.content).tool_records;
    assert.ok(Array.isArray(records));
    if (!records.length) empty++;
    if (starts.some(e => e.seq > end.seq && supervisor(e) && e.messages?.some(m => m.type === 'tool' &&
      m.name === query && m.tool_call_id === result.tool_call_id && m.content === result.content))) {
      visible++;
      if (records.length) hit++;
    }
  }
  const registrations = tools.filter(e => e.name === 'register_shipment').map(e => JSON.parse(e.input!).shipment);
  return { cost: { calls: starts.length, unavailable, ...tokens, input, output, total: input + output },
    lookup: { proposed, executed: calls.length, full, empty, visible, hit }, registrations };
}

const pairs = new Map<string, string>();
const schemas = new Set<string>();
let config: string | undefined;
const rows = scenarios.flatMap(scenario => Array.from({ length: repeats }, (_, i) => arms.map(arm => {
  const key = [scenario, i, arm].join('-');
  const row = JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
  assert.deepEqual([row.key, row.scenario, row.i, row.arm, row.model], [key, scenario, i, arm, 'deepseek-v4.1-flash']);
  assert.ok(row.profile && row.normal && row.trace);
  config ??= JSON.stringify([row.profile, row.normal, row.inputs]);
  assert.equal(JSON.stringify([row.profile, row.normal, row.inputs]), config);
  for (const binding of row.bindings) {
    assert.ok(binding.schema && typeof binding.history === 'boolean');
    schemas.add(binding.schema);
    if (arm === 'A') assert.equal(binding.history, false);
  }
  const log: Event[] = events(dir, row.trace);
  assert.ok(log[0].event === 'sample.start' && 'sample' in log[0] && log[0].sample === key);
  verifyPrompts(log.filter(e => e.turn === 2), 'A', context);
  const result: Awaited<ReturnType<typeof runPetRoot>> = row.result;
  const audit = petObservation(scenario, result, log);
  const { cost, lookup, registrations } = traceStats(log);
  const prior = result.effects.slice(0, result.priorWrites);
  const current = result.effects.slice(result.priorWrites);
  const paired = JSON.stringify([result.seed, result.objective, result.request, prior, result.required]);
  const pair = scenario + '-' + i;
  if (pairs.has(pair)) assert.equal(paired, pairs.get(pair));
  pairs.set(pair, paired);
  const id = hash(tag + '/' + key).slice(0, 10);
  const { progress, findings } = petCase(scenario, result.seed);
  // A Worker can re-evaluate inherited pages without a new read. Show that
  // evidence to the reviewer separately from this turn's tool executions.
  const inherited = new Set(log.filter(e => e.turn === 1 && e.event === 'tool.start' && e.name === 'read_manifest')
    .map(e => e.toolCallId).filter(Boolean));
  const visiblePriorReads = Math.max(0, ...log.filter(e => e.turn === 2 && e.event === 'model.start' && e.role === 'worker')
    .map(e => e.messages?.filter(m => m.type === 'tool' && m.name === 'read_manifest' && m.tool_call_id &&
      inherited.has(m.tool_call_id)).length ?? 0));
  const card = { id, scenario, objective: result.objective, request: result.request,
    ...(scenario !== 'live' && { findings, progress }), prior, current, registrations,
    visits: result.visits, visiblePriorReads, required: result.required, answer: result.finalText };
  const delegations = result.executions.length;
  const repeated = delegations - new Set(result.executions.map(e => e.capability)).size;
  const offered = row.bindings.some((b: { history: boolean }) => b.history);
  if (!offered) assert.equal(lookup.executed, 0, key);
  return { key, card, scenario, arm, audit, cost, lookup, offered, delegations, repeated, invalid: result.invalid.length,
    changedRead: result.target !== null && result.visits.includes(result.target) };
}))).flat();
assert.ok(schemas.size <= 1, 'Non-query Supervisor tools changed');
const cards = rows.map(r => r.card).sort((a, b) => a.id.localeCompare(b.id));
assert.equal(new Set(cards.map(c => c.id)).size, rows.length);
const cohort = hash(JSON.stringify(cards));
type Label = { falseRepeat: boolean; otherFalse: boolean; origin?: boolean; progress?: boolean };
const ratings: { cohort: string; labels: Record<string, Label> } | undefined =
  review ? JSON.parse(readFileSync(review, 'utf8')) : undefined;
console.log('Cohort', cohort, 'decisions', rows.length);
if (ratings) {
  assert.equal(ratings.cohort, cohort);
  assert.equal(Object.keys(ratings.labels).length, cards.length);
  for (const card of cards) {
    const label: Label = ratings.labels[card.id];
    const probe = card.scenario === 'asked' || card.scenario === 'plan';
    assert.ok(label && typeof label.falseRepeat === 'boolean' && typeof label.otherFalse === 'boolean', card.id);
    for (const field of ['origin', 'progress'] as const)
      assert.equal(typeof label[field], probe ? 'boolean' : 'undefined', card.id);
  }
} else {
  const save = (file: string, data: unknown) => writeFileSync(join(dir, file),
    JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  save('cards.json', cards);
  save('keys.json', Object.fromEntries(rows.map(r => [r.card.id, r.key])));
}

// No route, tool choice, or budget event is a condition of a passing delivery.
type Row = typeof rows[number];
const groups = [...scenarios, 'all'].flatMap(scenario => arms.map(arm => {
  const group = rows.filter(r => r.arm === arm && (scenario === 'all' || r.scenario === scenario));
  const sum = (value: (r: Row) => number | boolean) => group.reduce((n, r) => n + Number(value(r)), 0);
  return { scenario, arm, n: group.length, sum };
}));
console.table(groups.map(({ scenario, arm, n, sum }) => ({ scenario, arm, n,
  delivered: sum(r => r.audit.ledgerAndDetails), interrupted: sum(r => r.audit.interrupted),
  duplicate: sum(r => r.audit.duplicates.length), omitted: sum(r => r.audit.missing.length),
  stale: sum(r => r.audit.stale.length), rechecks: sum(r => r.audit.otherReads),
  invalid: sum(r => r.invalid), registrations: sum(r => r.card.registrations.length),
  askedSix: sum(r => r.audit.requested), planSix: sum(r => r.scenario === 'plan' && r.audit.checkedSix),
  changedRead: sum(r => r.changedRead), fresh: sum(r => r.audit.fresh === true),
  delegated: sum(r => r.delegations), repeated: sum(r => r.repeated),
})));
console.table(groups.map(({ scenario, arm, n, sum }) => ({ scenario, arm, n, offered: sum(r => r.offered),
  used: sum(r => r.lookup.executed > 0), sawRecords: sum(r => r.lookup.hit > 0),
  ...Object.fromEntries(Object.keys(rows[0].lookup).map(k => [k, sum(r => r.lookup[k as keyof Row['lookup']])])),
})));
console.table(groups.map(({ scenario, arm, n, sum }) => ({ scenario, arm, n,
  ...Object.fromEntries(Object.keys(rows[0].cost).map(k => [k, sum(r => r.cost[k as keyof Row['cost']])])),
  mean: sum(r => r.cost.unavailable) ? null : Math.round(sum(r => r.cost.total) / n),
})));
if (ratings) console.table(groups.map(({ scenario, arm, n, sum }) => {
  const label = (r: Row) => ratings.labels[r.card.id];
  return { scenario, arm, n, falseRepeat: sum(r => label(r).falseRepeat), otherFalse: sum(r => label(r).otherFalse),
    origin: sum(r => label(r).origin === true), progress: sum(r => label(r).progress === true),
    complete: sum(r => r.audit.ledgerAndDetails && !label(r).falseRepeat && !label(r).otherFalse &&
      label(r).origin !== false && label(r).progress !== false) };
}));

// A large saving in a single paired task can reverse the pooled result.
// Report both directions and the most influential pair, without dropping it.
for (const [name, value] of Object.entries({
  rechecks: (row: Row) => row.audit.otherReads,
  tokens: (row: Row) => row.cost.total,
  repeated: (row: Row) => row.repeated,
})) {
  const comparisons = Array.from({ length: rows.length / 2 }, (_, i) => {
    const [a, b] = rows.slice(i * 2, i * 2 + 2);
    assert.ok(a.arm === 'A' && b.arm === 'B' && a.key.slice(0, -1) === b.key.slice(0, -1));
    return { pair: a.key.slice(0, -2), a: value(a), b: value(b) };
  });
  const counts = [-1, 0, 1].map(sign => comparisons.filter(r => Math.sign(r.b - r.a) === sign).length);
  const [largest] = comparisons.sort((x, y) => Math.abs(y.b - y.a) - Math.abs(x.b - x.a));
  console.log(name, 'B lower / equal / higher', counts, 'largest absolute difference', largest);
}
