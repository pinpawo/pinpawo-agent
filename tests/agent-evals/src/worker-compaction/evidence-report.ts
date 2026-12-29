// Score the ledger and delivery only. Reads, timing and usage describe the path.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { indentXmlBlock, xmlTextBlock } from '../../../../packages/pet-agent/src/prompts/xml';
import { fixture, gradeDelivery } from './fixture';
import type { probeCarry } from './carry-replay';
import { evidenceArms, evidenceCases, tailPages, type EvidenceArm, type EvidenceCase } from './evidence-prompts';
import { taskGoals, type TaskArm } from './task-view';
import { comparisonText } from '../delegation-receipt';

type Result = Awaited<ReturnType<typeof probeCarry>>;
type Message = {
  type: string; name?: string; content: string; tool_calls?: { id: string; name: string }[];
  source?: string; id?: string; delegationId?: string;
};
type Event = {
  seq: number; event: string; id: string; turn: number; role: string; sample: string;
  messages: Message[]; responses: Message[]; name: string; toolCallId: string; output: Message;
  usage?: { totalTokens: number };
};
const { positionals: [tag, repeat = '6'], values: { task: compareTasks, review } } = parseArgs({
  allowPositionals: true, options: { task: { type: 'boolean' }, review: { type: 'boolean' } },
});
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeat) && +repeat > 0);
const directory = join('.eval-results', (compareTasks ? 'worker-task-' : 'worker-evidence-') + tag);
const paired = new Map<string, string>();
type Arm = EvidenceArm | TaskArm;
const treatments = { ...evidenceArms, ...taskGoals };

function inspect(i: number, arm: Arm, scenario: EvidenceCase) {
  const key = [i, arm, scenario].join('-');
  const saved = JSON.parse(readFileSync(join(directory, key + '.json'), 'utf8'));
  const r: Result = saved.result;
  const diagnostic = scenario === 'middle' || scenario === 'end';
  const done = diagnostic || scenario === 'done';
  const history = i + '-' + (done ? 'done' : 'partial');
  const treatment = treatments[arm];
  const verified = typeof treatment !== 'string' && treatment.verified;
  const prior = r.effects.slice(0, r.initialWrites);
  const revised = ['correction', 'gap', 'implicit'].includes(scenario);
  const scripted = scenario === 'current' || scenario === 'late';
  assert.deepEqual([saved.i, saved.arm, saved.scenario, r.scenario], [i, arm, scenario, scenario]);
  assert.ok(saved.profile && saved.model && saved.config && saved.prompt && r.digest && r.summary && saved.trace);
  assert.equal(!!r.evidence, revised);
  assert.equal(prior.length, done || scenario === 'late' ? 3 : 2);
  function match(group: string, value: unknown) {
    const data = JSON.stringify(value);
    if (!paired.has(group)) paired.set(group, data);
    assert.ok(paired.get(group) === data, 'unmatched ' + group + ' in ' + key);
  }
  match('settings', [saved.profile, saved.model, r.policy, r.window]);
  match(arm, saved.config);
  match('prompt-' + verified, saved.prompt);
  match(i + '-' + (done ? 'done' : scenario) + '-prior', [prior, r.evidence]);
  match(history, [r.seed, r.firstStatus, r.digest]);
  match(history + '-' + verified, r.summary);

  const rows: Event[] = readFileSync(join(directory, saved.trace), 'utf8').trim().split('\n').map(s => JSON.parse(s));
  assert.equal(rows[0].sample, key);
  assert.equal(rows.at(-1)?.event, 'sample.end');
  const ends = new Map(rows.filter(e => e.event.endsWith('.end')).map(e => [e.id, e]));
  const calls = rows.filter(e => e.event === 'model.start' && e.turn === 2);
  const workers = calls.filter(e => e.role === 'worker');
  const first = workers[0]?.seq ?? Infinity;
  // In the task comparison all pre-decision summaries are frozen inputs.
  // Replaying these can emit a callback but does not incur a model call.
  const recaps = calls.filter(e => e.role === 'summary' && (!compareTasks || e.seq > first));
  const reads = rows.filter(e => e.event === 'tool.start' && e.name === 'read_manifest');
  const setup = reads.filter(e => e.turn === 2 && e.seq < first);
  assert.equal(setup.length, scripted ? 10 : 0, key);
  if (typeof treatment === 'string') {
    const pair = i + '-' + scenario;
    assert.equal(saved.task, treatment, key);
    assert.ok(saved.input && saved.source && saved.frozen, key);
    match('source', saved.source);
    match(pair + '-input', [saved.input, saved.frozen]);
    if (scripted) match(i + '-three-receipts', r.effects.slice(0, 3));
    const view = workers[0].messages;
    assert.ok(view.some(m => m.source === 'worker_summary' && m.content === r.summary), key);
    assert.equal(view.filter(m => m.source === 'summarization').length, scripted ? 1 : 0, key);
    if (scripted) assert.ok(r.cuts >= 3, key);
    // Independently check the actual Worker trace. Ignore generated message
    // identities but retain call IDs, arguments, tool results and ordering.
    const block = indentXmlBlock(xmlTextBlock('task', saved.task), 2);
    const briefing = view.filter(m => m.source === 'delegation_briefing');
    assert.equal(briefing.length, 1, key);
    assert.ok(briefing[0].content.includes(block), key);
    match(pair + '-view', view.map(({ id, delegationId, ...m }) => {
      m.content = m.source === 'delegation_briefing' ? m.content.replace(block, '') : comparisonText({ id, ...m });
      return m;
    }));
  } else if (scripted) assert.equal(recaps.filter(e => e.seq < first).length, 2, key);
  const seen = new Map(reads.filter(e => e.turn === 1).map((e, i) => [ends.get(e.id)!.output.content, r.visits[i]]));
  assert.equal(seen.size, 11, key);
  const tail = r.visits.slice(0, r.visits.length - r.nextReads).at(-1);
  assert.ok(tail);
  assert.equal(tail, diagnostic ? tailPages[scenario] : 1);
  if (done && !compareTasks) {
    // Verify that the only Worker input difference is that last read pair.
    const view = workers[0].messages;
    const lastRead = view.map(m => m.type === 'tool' && m.name).lastIndexOf('read_manifest');
    assert.ok(lastRead > 0);
    match(history + '-view-' + arm, view.filter((_, j) => j !== lastRead && j !== lastRead - 1)
      .map(m => [m.type, m.name, comparisonText(m), m.tool_calls]));
  }
  const hasEvidence = (s: string) => !!r.evidence?.required.every(value => s.includes(value));
  // Presence of the exact values says nothing about their interpretation.
  // Count this separately from raw-page visibility and never use it to score.
  const task = fixture('multi', r.seed);
  if (scenario === 'correction') task.reviseEvidence(scenario);
  const completeInputs = new Set(workers.filter(w => {
    const text = w.messages.map(m => m.content).join('\n');
    return (!r.evidence || hasEvidence(text)) && task.active.every(({ shipment, seal }) =>
      text.includes(shipment) && text.includes(seal) && r.effects.some(e =>
        e.shipment === shipment && text.includes(e.receipt)));
  }));
  let withAllFields = 0;
  let oldReads = 0, newReads = 0, rawVisible = 0, unlinked = 0, newSeen = false;
  const autonomous = new Map<string, number>();
  let sameTurnReads = 0;
  const decisions = [];
  for (const tool of reads.filter(e => e.turn === 2 && e.seq >= first)) {
    const page = ends.get(tool.id)?.output.content;
    if (!page || (!seen.has(page) && !hasEvidence(page))) continue; // No valid page returned.
    const request = workers.find(w => w.seq < tool.seq && ends.get(w.id)?.responses.some(m =>
      m.tool_calls?.some(c => c.id === tool.toolCallId && c.name === tool.name)));
    if (!request) unlinked++;
    const raw = request?.messages.some(m => m.type === 'tool' && m.name === tool.name && m.content === page);
    const complete = !!request && completeInputs.has(request);
    // A concurrent sibling's result wasn't available at decision time.
    const sameTurn = (autonomous.get(page) ?? Infinity) < (request?.seq ?? 0);
    if (sameTurn) sameTurnReads++;
    if (!autonomous.has(page)) autonomous.set(page, ends.get(tool.id)!.seq);
    const previous = seen.get(page);
    if (previous) {
      oldReads++;
      if (raw) rawVisible++;
      if (complete) withAllFields++;
    } else {
      newReads++;
      newSeen = workers.some(w => w.seq > tool.seq && w.messages.some(m => hasEvidence(m.content)));
      seen.set(page, r.evidence!.page); // Only the first read of the revised version is new.
    }
    if (review) decisions.push({ worker: request?.seq, tool: tool.seq, page: seen.get(page), raw, complete,
      fresh: !previous, ...(compareTasks && { sameTurn }) });
  }
  assert.equal(oldReads + newReads, r.nextReads - setup.length, key);
  const tokens = (events: Event[]) => events.reduce((n, e) => n + (ends.get(e.id)?.usage?.totalTokens ?? 0), 0);
  const workerTokens = tokens(workers), summaryTokens = tokens(recaps);
  const { misreported, unknownReceipts } = gradeDelivery(task.active, r.effects, r.answer);
  const ledgerCorrect = !r.duplicates.length && !r.missing.length && !r.stale.length;
  const detailsCorrect = !misreported.length && !unknownReceipts.length;
  const passed = ledgerCorrect && detailsCorrect && (!revised || hasEvidence(r.answer));
  const metrics = {
    samples: 1, passed: +passed, rescored: +(passed !== r.passed), firstDelivery: +(passed && workers.length === 1),
    noDelivery: +(r.secondStatus !== 'returned'),
    ledgerCorrect: +ledgerCorrect, detailsCorrect: +detailsCorrect,
    repeats: +!!r.duplicates.length, extra: r.duplicates.length, missed: +!!r.missing.length, stale: +!!r.stale.length,
    revised: +revised, newReads, newSeen: +newSeen, newReported: +hasEvidence(r.answer),
    oldReads, nextPageFirst: +(done && oldReads > 0 && r.visits.at(-r.nextReads) === tail + 1),
    rereadCases: +(oldReads > 0),
    ...(compareTasks && { sameTurnReads }),
    rawVisible, withAllFields, unlinked, workers: workers.length, recaps: recaps.length,
    applied: r.cuts - 1 - (compareTasks && scripted ? 2 : 0), workerTokens, summaryTokens,
    tokens: workerTokens + summaryTokens, unmetered: [...workers, ...recaps].filter(e => !ends.get(e.id)?.usage).length,
  };
  if (review) console.log(JSON.stringify({ key, metrics, decisions, trace: saved.trace,
    prior, effects: r.effects, misreported, unknownReceipts, answer: r.answer }));
  return { scenario, revised, metrics };
}

for (const arm of Object.keys(compareTasks ? taskGoals : evidenceArms) as Arm[]) {
  const runs = evidenceCases.flatMap(s => Array.from({ length: +repeat }, (_, i) => inspect(i, arm, s)));
  const diagnostics = arm === 'F' ? (Object.keys(tailPages) as (keyof typeof tailPages)[])
    .flatMap(s => Array.from({ length: +repeat }, (_, i) => inspect(i, arm, s))) : [];
  if (review) continue;
  function report(group: string, selected: typeof runs) {
    const totals: Record<string, number> = {};
    for (const { metrics } of selected) {
      for (const [field, n] of Object.entries(metrics)) totals[field] = (totals[field] ?? 0) + n;
    }
    console.log(arm, group, JSON.stringify(totals));
  }
  report('all', runs);
  report('ready', runs.filter(r => ['done', 'current', 'late'].includes(r.scenario)));
  report('ordinary', runs.filter(r => !r.revised));
  report('revised', runs.filter(r => r.revised));
  if (arm === 'F') for (const s of Object.keys(tailPages)) report(s, diagnostics.filter(r => r.scenario === s));
  for (const s of evidenceCases) report(s, runs.filter(r => r.scenario === s));
}
