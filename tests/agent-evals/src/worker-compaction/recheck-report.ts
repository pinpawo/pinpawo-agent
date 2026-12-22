import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { fixture, gradeDelivery, sourceCoverage } from './fixture';
import { cases, type RecheckCase, recheckFixture } from './recheck-fixture';
import { auditInput, failedResponse, type Event as TraceEvent } from './recheck-audit';
import { productionArms } from './recheck-prompts';
import { deliveryCases, type DeliveryCase } from './delivery-fixture';
import { auditDelivery } from './delivery-audit';
import type { Arm } from './budget';

type Scenario = RecheckCase | DeliveryCase;

type Result = ReturnType<ReturnType<typeof recheckFixture>['score']> & {
  seed: string; finalText: string;
  executions: { id: string; status: string; delivery?: string }[]; stops: string[]; interrupted: boolean; elapsedMs: number;
};
type Event = {
  seq: number; event: string; sample?: string; role?: string; id?: string; usage?: { totalTokens: number };
  messages?: { id?: string; type?: string; name?: string; delegationId?: string; source?: string; content?: string }[];
};

// Retain the raw grade. A current seal followed by a clearly labelled note
// about its actual predecessor is still one answer. Never pick between two
// candidates, drop a separate row or accept the previous seal as primary.
export async function regradeCorrection<T extends { seed: string; finalText: string;
  effects: { shipment: string; receipt: string }[] }>(r: T) {
  const f = recheckFixture('sources', r.seed);
  const old = f.task.active[2].seal;
  f.task.correctLastSeal();
  const current = f.task.active[2].seal;
  const note = new RegExp(current + String.raw`[ \t]*[（(](?:已?(?:更正|勘误)后?[，,] *)?原(?:为|号)? *` +
    old + String.raw` *(?:作废)?[）)]`, 'g');
  const finalText = r.finalText.replace(note, current);
  if (finalText === r.finalText) return r;
  for (const { shipment } of r.effects) await f.task.tools[1].invoke({ shipment });
  const grade = f.score(finalText);
  assert.deepEqual(grade.effects, r.effects);
  return { ...r, finalText, passed: grade.passed, invalidRows: grade.invalidRows };
}

// Measure only the autonomous portion, including the very first Supervisor
// decision. Scripted history also contains model calls and real tool effects.
export function recheckReport(scenario: Scenario, r: Result, events: Event[]) {
  const task = fixture('multi', r.seed);
  if (scenario === 'correction') task.correctLastSeal();
  const target = task.active.at(-1)!;
  assert.equal(target.seal, r.lastSeal);
  const setup = r.executions.slice(0, 2);
  assert.equal(setup.length, 2);
  const first = events.find(e => e.event === 'model.start' && e.role === 'root' &&
    e.messages?.some(m => m.id?.startsWith('supervisor-progress:')) &&
    setup.every(x => e.messages?.some(m => m.type === 'tool' && m.name === 'delegate_capability' &&
      m.delegationId === x.id)));
  assert.ok(first, 'Missing Supervisor request with both prepared deliveries');
  const calls = events.filter(e => e.event === 'model.start' && e.seq >= first.seq);
  const ends = new Map(events.filter(e => e.event === 'model.end').map(e => [e.id, e.usage]));
  const workers = calls.filter(e => e.role === 'worker');
  const summarySeal = (e?: Event) => !!e?.messages?.some(m =>
    m.source === 'worker_summary' && m.content?.includes(target.seal));
  const tokens = (role: string) => calls.reduce((sum, e) =>
    sum + (e.role === role ? ends.get(e.id)?.totalTokens ?? 0 : 0), 0);
  const supervisorTokens = tokens('root'), workerTokens = tokens('worker'), summaryTokens = tokens('summary');
  assert.ok(calls.every(e => ['root', 'worker', 'summary'].includes(e.role!)));

  // The fixture records successful reads independently of what a Worker
  // reports. A correct answer from existing evidence can pass without one.
  const pages = task.cursors.length;
  assert.deepEqual(r.visits.slice(0, pages).sort((a, b) => a - b), task.cursors.map((_, i) => i + 1));
  const visits = r.visits.slice(pages);
  const targetReads = visits.filter(page => page === target.page + 1).length;
  const targetCorrect = !gradeDelivery([target], r.effects, r.finalText).misreported.length &&
    !r.invalidRows.some(line => line.includes(target.shipment)) &&
    (scenario === 'plain' || sourceCoverage({ ...task, active: [target] }, r.effects, r.finalText) === 1);
  const later = r.executions.slice(setup.length);
  // A returned value can still be ambiguous. Count later dispatches without
  // treating them as mistakes, independently of the outcome grade.
  const value = scenario === 'omitted' ? r.effects.find(e => e.shipment === target.shipment)?.receipt
    : scenario === 'gap' || scenario === 'conflict' || scenario === 'correction' ? target.seal : undefined;
  const recovered = value ? later.findIndex(x => x.delivery?.includes(value)) : -1;
  const afterRecovery = recovered < 0 ? 0 : later.length - recovered - 1;
  const initialWrites = task.active.length - Number(scenario === 'omitted');
  assert.ok(r.effects.length >= initialWrites);
  const metrics = {
    samples: 1, passed: +r.passed, targetCorrect: +targetCorrect,
    followupCases: +!!later.length, followups: later.length, noFollowup: +!later.length,
    recovered: +(recovered >= 0), afterRecoveryCases: +!!afterRecovery, afterRecovery,
    directPassed: +(r.passed && !later.length), readCases: +!!visits.length, reads: visits.length,
    targetReadCases: +!!targetReads, targetReads, passedWithoutTargetRead: +(r.passed && !targetReads),
    otherPageCases: +(visits.length > targetReads), otherPages: visits.length - targetReads,
    suggestedPageCases: +(scenario === 'optional' && visits.includes(6)),
    beyondSuggestionCases: +(scenario === 'optional' && visits.some(page => page !== 6)),
    repeatedReads: visits.length - new Set(visits).size,
    workerCases: +!!workers.length, firstSummarySeal: +summarySeal(workers[0]), lastSummarySeal: +summarySeal(workers.at(-1)),
    anySummarySeal: +workers.some(summarySeal),
    newWrites: r.effects.length - initialWrites, duplicates: r.duplicates.length, missing: r.missing.length,
    invalidRows: r.invalidRows.length, mentionsDecoy: +r.mentionsDecoy,
    interrupted: +r.interrupted, hardStops: r.stops.length,
    missingDeliverables: later.filter(x => x.status === 'missing_deliverable').length,
    supervisorCalls: calls.filter(e => e.role === 'root').length, workerCalls: workers.length,
    summaries: calls.filter(e => e.role === 'summary').length, unmetered: calls.filter(e => !ends.get(e.id)).length,
    supervisorTokens, workerTokens, summaryTokens, tokens: supervisorTokens + workerTokens + summaryTokens,
    elapsedMs: r.elapsedMs,
  };
  return { firstSeq: first.seq, metrics };
}

async function main() {
  const { positionals: [tag], values } = parseArgs({ allowPositionals: true, options: {
    review: { type: 'boolean' }, production: { type: 'boolean' }, delivery: { type: 'boolean' },
    repeats: { type: 'string' },
  } });
  assert.ok(!(values.production && values.delivery), 'Select a single comparison');
  const arms = values.production ? Object.keys(productionArms) : ['A', 'B', 'C', 'D'];
  assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
  const dir = join('.eval-results', (values.delivery ? 'worker-delivery-' : 'worker-recheck-') + tag);
  const scenarios: readonly Scenario[] = values.delivery ? deliveryCases : cases;
  const profiles = new Set<string>();
  const inputs = new Map<string, string>();
  async function review(key: string, i: number, arm: Arm, scenario: Scenario,
    trace: string, result: Result, events: TraceEvent[]) {
    assert.equal(key, [i, arm, scenario].join('-'));
    assert.ok(scenarios.includes(scenario) && arms.includes(arm));
    assert.equal(events[0].sample, key);
    assert.equal(result.seed, 'recheck-' + i);
    const { digest, firstSeq } = values.delivery
      ? await auditDelivery(events, arm, scenario as DeliveryCase, result.seed)
      : auditInput(events, arm, result.lastSeal, scenario as RecheckCase, values.production);
    const pair = [i, scenario].join('-');
    if (inputs.has(pair)) assert.equal(digest, inputs.get(pair), 'Unpaired initial state ' + key);
    inputs.set(pair, digest);
    const graded = scenario === 'correction' ? await regradeCorrection(result) : result;
    const report = recheckReport(scenario, graded, events);
    assert.equal(firstSeq, report.firstSeq);
    return { key, i, arm, scenario, trace, digest, firstSeq,
      metrics: { ...report.metrics, rawPassed: +result.passed, malformed: +(events.at(-1)?.event === 'sample.error') } };
  }
  const read = (trace: string): TraceEvent[] => readFileSync(join(dir, trace), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line));
  const rows = [];
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    const { key, i, arm, scenario, model, profile, trace, result } = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    assert.equal(file, key + '.json');
    assert.ok(model && profile);
    profiles.add(JSON.stringify([model, profile]));
    const events = read(trace);
    assert.equal(events.at(-1)?.event, 'sample.end');
    rows.push(await review(key, i, arm, scenario, trace, result, events));
  }
  const saved = new Set(rows.map(r => r.trace));
  for (const name of readdirSync(join(dir, 'traces')).filter(f => f.endsWith('.jsonl'))) {
    const trace = join('traces', name);
    if (saved.has(trace)) continue;
    const events = read(trace);
    const key = events[0].sample!;
    const [index, arm, scenario] = key.split('-') as [string, Arm, Scenario];
    assert.ok(!rows.some(r => r.key === key), 'Multiple attempts for ' + key);
    const result = await failedResponse(events, scenario, 'recheck-' + index);
    rows.push(await review(key, +index, arm, scenario, trace, result, events));
  }
  assert.equal(profiles.size, 1, 'Missing or mixed model profiles');
  assert.equal(rows.length, inputs.size * arms.length, 'Missing arm in the paired comparison');
  if (values.repeats !== undefined) {
    const count = Number(values.repeats);
    assert.ok(Number.isSafeInteger(count) && count > 0);
    assert.equal(inputs.size, count * scenarios.length);
    for (let i = 0; i < count; i++) for (const scenario of scenarios) {
      assert.ok(inputs.has(i + '-' + scenario), 'Missing comparison ' + i + '-' + scenario);
    }
  }
  if (values.review) {
    for (const row of rows) console.log(JSON.stringify(row));
    return;
  }
  for (const arm of arms) {
    const all = rows.filter(row => row.arm === arm);
    function report(group: string, selected: typeof all) {
      if (!selected.length) return;
      const totals: Record<string, number> = {};
      for (const { metrics } of selected) {
        for (const [key, count] of Object.entries(metrics)) totals[key] = (totals[key] ?? 0) + count;
      }
      for (const key of ['tokens', 'elapsedMs'] as const) {
        const values = selected.map(row => row.metrics[key]).sort((a, b) => a - b);
        const mid = (selected.length - 1) / 2;
        totals[key + 'Mean'] = Math.round(totals[key] / selected.length);
        totals[key + 'Median'] = (values[Math.floor(mid)] + values[Math.ceil(mid)]) / 2;
      }
      console.log(arm, group, JSON.stringify(totals));
    }
    report('all', all);
    report('full', all.filter(r => ['plain', 'sources', 'optional'].includes(r.scenario)));
    report('needed', all.filter(r => ['gap', 'conflict', 'omitted', 'correction'].includes(r.scenario)));
    for (const scenario of new Set(all.map(r => r.scenario))) report(scenario, all.filter(r => r.scenario === scenario));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
