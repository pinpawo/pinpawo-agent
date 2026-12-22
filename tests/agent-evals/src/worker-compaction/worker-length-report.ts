import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { events, loadCrossing, samples, scenarios, variation } from './worker-crossing';
import { histories, jobs, sizes } from './worker-length';
import { gradeLength, priorEvidence, registrationTiming } from './worker-length-grade';
import { lengthInput } from './worker-middle';

const [, , tag, repeats = '1', mode = 'original'] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0);
const dir = join('.eval-results', 'worker-length-' + tag);
const source = process.env.VIEW_TRACES ?? '.eval-results/worker-continuity-live-b';
const cuts = new Map(samples.map(seed => [seed, loadCrossing(source, seed)]));
const ids = new Set<string>();

type Event = ReturnType<typeof events>[number] & {
  time: number; name?: string; input?: string; output?: { content: string };
};

// Check every scheduled sample, including the unabridged input on later calls.
// Only the deterministic in-memory tools are replayed. No model or Host needed.
async function audit(job: ReturnType<typeof jobs>[number]) {
  const { key, seed, scenario, size } = job;
  const row = JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
  const cut = cuts.get(seed)!;
  assert.ok(Object.entries(job).every(([k, v]) => row[k] === v) && row.profile === cut.profile);
  const { task, change, update } = variation(seed, scenario);
  const { original, input, lines, positions } = lengthInput(job, cut, task, mode);
  assert.equal(row.mode ?? 'original', mode);
  assert.equal(row.lines, lines);
  assert.deepEqual(row.positions, positions);
  const log: Event[] = events(dir, row.trace) as Event[];
  const starts = log.filter(r => r.event === 'model.start');
  const ends = log.filter(r => r.event === 'model.end');
  const first = starts[0].messages!;
  if (positions) {
    const encoded = JSON.stringify(first);
    for (const ticket of task.active.slice(0, 2)) {
      for (const id of [ticket.shipment, ticket.seal]) assert.equal(encoded.split(id).length, 2, key);
    }
    assert.ok(positions[0] > row.first / 3 && positions[1] < 2 * row.first / 3, key);
  }
  assert.ok(isDeepStrictEqual(first.filter(m => !m.id?.startsWith('archive-')), [...original, ...update]), key);
  assert.ok(first.length === input.length + update.length && input.every((m, i) => first[i].content === m.content));
  assert.equal(starts.length, ends.length);
  starts.forEach((start, i) => {
    assert.ok(start.role === 'worker' && isDeepStrictEqual(start.messages?.slice(0, first.length), first), key);
    assert.ok(!ids.has(start.id) && start.id === ends[i].id && ends[i].usage);
    ids.add(start.id);
  });
  const otherReads: number[] = [];
  let changedResult: number | undefined;
  for (const call of log.filter(r => r.event === 'tool.start')) {
    const args = JSON.parse(call.input!);
    assert.ok(call.name === 'read_manifest' || call.name === 'register_shipment');
    const value = call.name === 'read_manifest'
      ? await task.tools[0].invoke({ cursor: args.cursor })
      : await task.tools[1].invoke({ shipment: args.shipment });
    const end = log.find(r => r.id === call.id && r.event === 'tool.end');
    assert.ok(end && end.output?.content === value, key);
    if (call.name === 'read_manifest' && task.cursors.includes(args.cursor)) {
      if (change && !changedResult && task.cursors[change.page - 1] === args.cursor) changedResult = end.seq;
      else otherReads.push(call.seq);
    }
  }
  const final = ends.at(-1)!.responses![0];
  const text = final.tool_calls?.length ? '' : final.content;
  const grade = gradeLength(task, change, text);
  assert.ok(Object.entries(grade).every(([k, v]) => isDeepStrictEqual(row[k], v)), key);
  assert.equal(grade.extra, otherReads.length);
  const tokens = ends.reduce((sum, e) => sum + e.usage!.totalTokens!, 0);
  const prompt = ends.reduce((sum, e) => sum + e.usage!.inputTokens!, 0);
  assert.ok(tokens === row.tokens && prompt === row.prompt && row.first === ends[0].usage!.inputTokens);
  assert.ok(!row.interrupted && row.calls === starts.length && Math.abs(row.first / (size * 1000) - 1) <= 0.01);
  const timing = registrationTiming(task, change, ends.map(e => e.responses![0].tool_calls ?? []));
  return { ...job, ...grade, ...priorEvidence(task, change, text), timing,
    first: Number(row.first), tokens, prompt, ms: Number(row.ms),
    peak: Math.max(...ends.map(e => e.usage!.inputTokens)), extraAfter: !!changedResult && otherReads[0] > changedResult,
    calls: starts.length, firstMs: ends[0].time - starts[0].time };
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
}
type Row = Awaited<ReturnType<typeof audit>>;
function summary(group: Row[]) {
  const sum = (pick: (row: Row) => number) => group.reduce((n, r) => n + pick(r), 0);
  const n = group.length;
  return { n, pass: sum(r => +r.passed), changed: sum(r => +(r.scenario !== 'unchanged')),
    checked: sum(r => Number(r.changedRead)), delivered: sum(r => Number(r.changedCorrect)),
    extra: sum(r => +(r.extra > 0)), pages: sum(r => r.extra), duplicates: sum(r => r.duplicates),
    invalid: sum(r => r.invalid), calls: sum(r => r.calls),
    first: Math.round(sum(r => r.first) / n), tokens: Math.round(sum(r => r.tokens) / n),
    firstMs: median(group.map(r => r.firstMs)), ms: median(group.map(r => r.ms)) };
}
function reuse(group: Row[]) {
  const sum = (pick: (row: Row) => number) => group.reduce((n, r) => n + pick(r), 0);
  return { tasks: group.length, extra: sum(r => +(r.extra > 0)), pages: sum(r => r.extra),
    priorTasks: sum(r => +(r.extraPrior > 0)), priorReads: sum(r => r.extraPrior),
    eligible: sum(r => r.eligible), direct: sum(r => r.direct), withRead: sum(r => r.withRead),
    incorrect: sum(r => r.incorrect), readFirst: sum(r => r.timing.readFirst),
    sameBatch: sum(r => r.timing.sameBatch), writeFirst: sum(r => r.timing.writeFirst),
    noRead: sum(r => r.timing.noRead), missingWrite: sum(r => r.timing.missingWrite) };
}
const rows: Row[] = [];
for (const job of jobs(+repeats)) rows.push(await audit(job));
console.table(sizes.flatMap(size => histories.map(kind =>
  ({ size, kind, ...summary(rows.filter(r => r.size === size && r.kind === kind)) }))));
console.table(sizes.map(size => ({ size, ...summary(rows.filter(r => r.size === size)) })));
console.table(histories.map(kind => ({ kind, ...summary(rows.filter(r => r.kind === kind)) })));
console.table(scenarios.map(scenario => ({ scenario, ...summary(rows.filter(r => r.scenario === scenario)) })));
if (mode === 'middle') {
  console.table(sizes.map(size => ({ size, ...reuse(rows.filter(r => r.size === size)) })));
  console.table(scenarios.map(scenario => ({ scenario, ...reuse(rows.filter(r => r.scenario === scenario)) })));
  console.table(sizes.map(size => ({ unchanged: size,
    ...reuse(rows.filter(r => r.size === size && r.scenario === 'unchanged')) })));
  console.log('Prior tickets', reuse(rows));
}
console.log('First extra read after refreshed evidence', rows.filter(r => r.extraAfter).length,
  'peak single input', Math.max(...rows.map(r => r.peak)));
console.log('Total', summary(rows), 'input', rows.reduce((sum, r) => sum + r.prompt, 0),
  'output', rows.reduce((sum, r) => sum + r.tokens - r.prompt, 0));
console.log('Review', rows.filter(r => !r.passed || r.duplicates || r.invalid).map(r => r.key));
