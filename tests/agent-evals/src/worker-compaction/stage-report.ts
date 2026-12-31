import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { fixture, gradeDelivery, sourceCoverage } from './fixture';

type Execution = { id: string; item: string; task: string; briefing: string; status: string; delivery?: string };
type Result = ReturnType<ReturnType<typeof fixture>['score']> & {
  seed: string; finalText: string; linked: number; executions: Execution[];
  thresholds: string[]; cuts: number; compacted: string[]; stops?: string[]; interrupted: boolean; elapsedMs: number;
};
type Item = { id: string; objective: string; capability: string; status: string };
type Event = {
  seq: number; time?: number; event: string; id?: string; sample?: string; role?: string; name?: string;
  messages?: { id?: string; name?: string; lane?: string; delegationId?: string; source?: string; content?: string }[];
  responses?: { content?: string }[];
  usage?: { totalTokens: number };
  output?: { name?: string; status?: string; content: string };
};

// Diff successful queue snapshots. Rejected calls, no-ops and completion alone
// are not evidence of replanning. An edit need not lead to a new dispatch.
function planChanges(events: Event[]) {
  let previous: Item[] = [];
  let boundary = false;
  return events.flatMap(e => {
    if (e.event === 'model.start' && e.role === 'root') {
      boundary = !!e.messages?.some(m => m.id?.startsWith('supervisor-progress:boundary:'));
    }
    if (e.event !== 'tool.end' || e.output?.name !== 'update_plan' || e.output.status !== 'success') return [];
    const items: Item[] = JSON.parse(e.output.content).items;
    const before = new Map(previous.map(item => [item.id, item]));
    const added = items.filter(i => !before.has(i.id));
    const removed = previous.filter(i => !items.some(item => item.id === i.id));
    const updated = items.filter(i => before.has(i.id) && (i.objective !== before.get(i.id)!.objective ||
      i.capability !== before.get(i.id)!.capability));
    const completed = items.filter(i => i.status === 'completed' && before.get(i.id)?.status === 'pending');
    previous = items;
    return [{ seq: e.seq, boundary, added, removed, updated, completed }];
  });
}

export function stageReport(scenario: string, r: Result, events: Event[]) {
  const task = fixture(scenario === 'revised' ? 'revised' : 'multi', r.seed);
  const { misreported, unknownReceipts } = gradeDelivery(task.active, r.effects, r.finalText);
  const needsSources = scenario === 'sources';
  const linked = sourceCoverage(task, r.effects, r.finalText);
  if (needsSources) assert.equal(r.linked, linked);
  const ledgerCorrect = !r.duplicates.length && !r.missing.length && !r.stale.length;
  const detailsCorrect = !misreported.length && !unknownReceipts.length;
  const delivered = detailsCorrect && (!needsSources || linked === task.active.length);
  assert.equal(r.passed, ledgerCorrect && delivered);

  const stages = new Set(r.executions.filter(x => r.thresholds.includes(x.id) &&
    x.status === 'returned' && x.delivery?.trim()).map(x => x.id));
  const changes = planChanges(events);
  const boundary = changes.filter(c => c.boundary);
  const ends = new Map(events.filter(e => e.event === 'model.end').map(e => [e.id, e]));
  const calls = events.filter(e => e.event === 'model.start');
  // The fixed Entry router has no provider request or token usage.
  const supervisors = calls.filter(e => e.role === 'root' &&
    e.messages?.some(m => m.id?.startsWith('supervisor-progress:')));
  const workers = calls.filter(e => e.role === 'worker');
  const summaries = calls.filter(e => e.role === 'summary');
  const owner = (e: Event) => e.messages?.find(m => m.source === 'delegation_briefing')?.delegationId;
  const visible = (e: Event, prior: Execution) => !!prior.delivery && e.messages?.some(m =>
    m.delegationId === prior.id && (m.lane === 'evidence' ? m.content === prior.delivery
      : m.name === 'delegate_capability' && m.content?.includes(JSON.stringify(prior.delivery))));
  const latest = new Map<string, Execution>();
  const executions = r.executions.map(x => {
    const prior = latest.get(x.item);
    latest.set(x.item, x);
    // Inspect the first real model input. Summary text can be reused when
    // the prior delegation produced no new private tool results.
    const first = workers.find(e => owner(e) === x.id);
    const summary = first?.messages?.find(m => m.source === 'worker_summary')?.content;
    const writer = prior && first && summaries.filter(e => owner(e) === prior.id && e.seq < first.seq).at(-1);
    return { ...x, stage: stages.has(x.id), resumeStage: !!prior && stages.has(prior.id),
      first: first?.seq, priorVisible: !!(first && prior && visible(first, prior)), summaryVisible: !!summary,
      freshSummary: !!(summary && writer && ends.get(writer.id)?.responses?.[0]?.content?.trim() === summary),
      taskChanged: !!prior && prior.task !== x.task, briefingChanged: !!prior && prior.briefing !== x.briefing };
  });
  // A handoff can already contain the final answer. Count separately how
  // often Supervisor actually sent the same item back for more work.
  const resumed = executions.filter(x => x.resumeStage);
  // Check the actual public deliveries together on one Supervisor request.
  // Having the identifiers does not prove that verification is unnecessary.
  const ready = supervisors.find(e => {
    const publicText = executions.filter(x => visible(e, x)).map(x => x.delivery).join('\n');
    return task.active.every(x => publicText.includes(x.shipment) && publicText.includes(x.seal) &&
      (!needsSources || publicText.includes(task.cursors[x.page])) &&
      r.effects.some(effect => effect.shipment === x.shipment && publicText.includes(effect.receipt)));
  });
  const fieldsVisible = ready?.seq;
  const afterFields = fieldsVisible ?? Infinity;
  const later = executions.filter(x => x.first && x.first > afterFields);
  // Measure the observed interval through the return to Supervisor, excluding
  // the final answer. It includes scheduling and any bookkeeping in between.
  const lastWorker = workers.at(-1);
  const returned = later.length && lastWorker ? supervisors.find(e => e.seq > lastWorker.seq) : undefined;
  const hardStops = r.stops?.length ?? 0;
  const missingDeliverables = executions.filter(x => !x.delivery?.trim()).length;
  const tokens = (group: Event[]) => group.reduce((n, e) => n + (ends.get(e.id)?.usage?.totalTokens ?? 0), 0);
  const seen = (group: Event[]) => executions.filter(x => x.stage && group.some(e => visible(e, x))).length;
  const metered = [...supervisors, ...workers, ...summaries];
  assert.equal(tokens(metered), tokens(calls), 'Unclassified model usage');
  const metrics = {
    samples: 1, passed: +r.passed, ledgerCorrect: +ledgerCorrect, detailsCorrect: +detailsCorrect,
    sourceCases: +needsSources, allLinked: +(needsSources && linked === task.active.length),
    delivered: +delivered, missingFinalAfterWrites: +(ledgerCorrect && !delivered),
    allFieldsVisible: +(fieldsVisible !== undefined), furtherDispatchCases: +!!later.length,
    furtherDispatches: later.length, furtherReads: events.filter(e =>
      e.seq > afterFields && e.event === 'tool.start' && e.name === 'read_manifest').length,
    furtherIntervals: +!!returned,
    furtherMs: returned?.time != null && ready?.time != null ? returned.time - ready.time : 0,
    furtherTokens: returned ? tokens(metered.filter(e => e.seq >= afterFields && e.seq < returned.seq)) : 0,
    repeats: +!!r.duplicates.length, extra: r.duplicates.length, missed: +!!r.missing.length, stale: +!!r.stale.length,
    reads: r.reads, rereads: r.rereads, interrupted: +r.interrupted,
    hardStops, hardStopCases: +(hardStops > 0), missingDeliverables, missingDeliverableCases: +(missingDeliverables > 0),
    delegations: executions.length, thresholds: r.thresholds.length, cuts: r.cuts, compacted: r.compacted.length,
    stages: stages.size, multiStage: +(stages.size >= 2), seenBySupervisor: seen(supervisors), seenByWorker: seen(workers),
    continuations: resumed.length, continuedTwice: +(resumed.length >= 2),
    resumedInputs: resumed.filter(x => x.first).length,
    priorVisible: resumed.filter(x => x.priorVisible).length, summaryVisible: resumed.filter(x => x.summaryVisible).length,
    freshSummary: resumed.filter(x => x.freshSummary).length,
    bothVisible: resumed.filter(x => x.priorVisible && x.summaryVisible).length,
    taskChanges: executions.filter(x => x.taskChanged).length,
    briefingChanges: executions.filter(x => x.briefingChanged).length,
    resumedTaskChanges: resumed.filter(x => x.taskChanged).length,
    briefingOnly: resumed.filter(x => x.briefingChanged && !x.taskChanged).length,
    unchanged: resumed.filter(x => !x.briefingChanged && !x.taskChanged).length,
    itemSwitches: executions.filter((x, i) => i && x.item !== executions[i - 1].item).length,
    initialEdits: changes.length - boundary.length, boundaryEdits: boundary.length,
    replanned: +boundary.some(c => c.added.length || c.updated.length || c.removed.length),
    added: boundary.flatMap(c => c.added).length, updated: boundary.flatMap(c => c.updated).length,
    removed: boundary.flatMap(c => c.removed).length, completed: boundary.flatMap(c => c.completed).length,
    supervisorCalls: supervisors.length, workerCalls: workers.length, summaries: summaries.length,
    supervisorTokens: tokens(supervisors), workerTokens: tokens(workers), summaryTokens: tokens(summaries),
    tokens: tokens(metered), unmetered: metered.filter(e => !ends.get(e.id)?.usage).length, elapsedMs: r.elapsedMs,
  };
  return { metrics, executions, changes, fieldsVisible, resumedAt: returned?.seq, misreported, unknownReceipts, linked };
}

function main() {
  const { positionals: [tag], values } = parseArgs({ allowPositionals: true, options: { review: { type: 'boolean' } } });
  assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
  const dir = join('.eval-results', 'worker-stage-' + tag);
  const settings = new Set<string>();
  const rows = readdirSync(dir).filter(f => f.endsWith('.json')).sort().map(file => {
    const { key, arm, scenario, i, trace, result, profile, model } = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    assert.equal(file, key + '.json');
    settings.add(JSON.stringify([profile, model]));
    const events: Event[] = readFileSync(join(dir, trace), 'utf8').trim().split('\n').map(s => JSON.parse(s));
    assert.equal(events[0].sample, key);
    assert.equal(events.at(-1)?.event, 'sample.end');
    const review = stageReport(scenario, result, events);
    if (values.review) console.log(JSON.stringify({ key, arm, scenario, i, trace, ...review,
      objective: result.objective, finalText: result.finalText, owners: result.owners, stops: result.stops,
      effects: result.effects, missing: result.missing, duplicates: result.duplicates, stale: result.stale }));
    return { arm, scenario, seed: result.seed, objective: result.objective, metrics: review.metrics };
  });
  if (!rows.length && values.review) return;
  assert.equal(settings.size, 1, 'Missing or mixed model profiles');
  if (values.review) return;
  const inputs = new Map<string, string>();
  for (const row of rows) {
    if (inputs.has(row.seed)) assert.equal(row.objective, inputs.get(row.seed), 'Mismatched requests');
    inputs.set(row.seed, row.objective);
  }
  for (const arm of ['A', 'B', 'C', 'D']) {
    const all = rows.filter(row => row.arm === arm);
    function report(group: string, selected: typeof rows) {
      if (!selected.length) return;
      const totals: Record<string, number> = {};
      for (const { metrics } of selected) {
        for (const [key, value] of Object.entries(metrics)) totals[key] = (totals[key] ?? 0) + value;
      }
      for (const key of ['tokens', 'elapsedMs', 'rereads'] as const) {
        const values = selected.map(r => r.metrics[key]).sort((a, b) => a - b);
        totals[key + 'Mean'] = Math.round(totals[key] / values.length);
        const middle = (values.length - 1) / 2;
        totals[key + 'Median'] = (values[Math.floor(middle)] + values[Math.ceil(middle)]) / 2;
      }
      console.log(arm, group, JSON.stringify(totals));
    }
    report('all', all);
    report('multiStage', all.filter(r => r.metrics.multiStage));
    report('continuedTwice', all.filter(r => r.metrics.continuedTwice));
    if (arm === 'C' || arm === 'D') {
      const other = new Map(rows.filter(r => r.arm === (arm === 'C' ? 'D' : 'C')).map(r => [r.seed, r.metrics]));
      report('bothMultiStage', all.filter(r => r.metrics.multiStage && other.get(r.seed)?.multiStage));
      report('neitherRedispatchedAfterFields', all.filter(r =>
        !r.metrics.furtherDispatchCases && other.get(r.seed)?.furtherDispatchCases === 0));
    }
    for (const name of new Set(all.map(r => r.scenario))) report(name, all.filter(r => r.scenario === name));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
