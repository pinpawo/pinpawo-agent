import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { events } from './worker-crossing';
import { grade, jobs, prepare, scenarios, studyArms } from './worker-verify';

const [, , tag, repeats = '4', study] = process.argv;
const arms = studyArms(study);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0);
const dir = join('.eval-results', 'worker-verify-' + tag);
const ids = new Set<string>();
const histories = new Map<string, unknown>();
type Event = ReturnType<typeof events>[number] & {
  sample?: string; name?: string; input?: string; toolCallId?: string;
  output?: { content: string; tool_call_id: string };
};

async function audit(job: ReturnType<typeof jobs>[number]) {
  const { key, seed, scenario } = job;
  const row = JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
  const { input, task, change, profile, seeded, prefixPages } = await prepare(job);
  assert.ok(Object.entries(job).every(([k, v]) => row[k] === v), key);
  assert.ok(row.profile === profile && row.model === 'deepseek-v4.1-flash', key);
  const log = events(dir, row.trace) as Event[];
  assert.ok(log[0].sample === key && log.at(-1)?.event === 'sample.end', key);
  const starts = log.filter(e => e.event === 'model.start');
  const ends = log.filter(e => e.event === 'model.end');
  assert.ok(starts.length && starts.length === ends.length && row.calls === starts.length, key);
  assert.ok(isDeepStrictEqual(starts[0].messages, input), key);
  // Across arms and repeats only the system prompt may vary at this cut.
  const pair = seed + '/' + scenario;
  if (!histories.has(pair)) histories.set(pair, input.slice(1));
  assert.ok(isDeepStrictEqual(histories.get(pair), input.slice(1)), key);
  let tokens = 0;
  let prompt = 0;
  for (const [i, start] of starts.entries()) {
    const end = ends[i];
    const previous = i ? starts[i - 1].messages! : input;
    assert.ok(start.role === 'worker' && isDeepStrictEqual(start.messages?.slice(0, previous.length), previous), key);
    assert.ok(!ids.has(start.id) && start.id === end.id && end.responses?.length === 1, key);
    ids.add(start.id);
    assert.ok(end.usage?.inputTokens && end.usage.totalTokens, key);
    tokens += end.usage.totalTokens;
    prompt += end.usage.inputTokens;
  }
  assert.equal(tokens, row.tokens, key);

  // First response counts requests. For actual reads, a batch sees only
  // registrations completed before the model issued that batch.
  const firstPages = ends[0].responses![0].tool_calls?.filter(c => c.name === 'read_manifest')
    .map(c => task.cursors.indexOf(c.args.cursor) + 1).filter(p => p > 0 && p <= prefixPages) ?? [];
  const firstOld = firstPages.length - Number(firstPages.includes(change?.page ?? 0));
  const outputs = new Map(log.filter(e => e.event === 'tool.end').map(e => [e.id, e.output]));
  let complete = false;
  let after = 0;
  let refreshed = false;
  let updateVisible = false;
  let afterUpdate = 0;
  for (const call of log) {
    if (call.event === 'model.start') {
      complete = task.score('').missing.length === 0;
      updateVisible = refreshed;
    }
    if (call.event !== 'tool.start') continue;
    const args = JSON.parse(call.input!);
    assert.ok(call.name === 'read_manifest' || call.name === 'register_shipment', key);
    const value = call.name === 'read_manifest'
      ? await task.tools[0].invoke({ cursor: args.cursor })
      : await task.tools[1].invoke({ shipment: args.shipment });
    const output = outputs.get(call.id);
    assert.ok(output?.content === value && output.tool_call_id === call.toolCallId, key);
    outputs.delete(call.id);
    if (call.name === 'read_manifest' && task.cursors.includes(args.cursor)) {
      if (!refreshed && change && args.cursor === task.cursors[change.page - 1]) refreshed = true;
      else {
        if (complete) after++;
        if (updateVisible) afterUpdate++;
      }
    }
  }
  assert.equal(outputs.size, 0, key);
  const final = ends.at(-1)!.responses![0];
  const text = row.interrupted || final.tool_calls?.length ? '' : final.content;
  const result = grade(task, change, text, seeded, prefixPages);
  assert.ok(Object.entries(result).every(([k, v]) => isDeepStrictEqual(row[k], v)), key);
  const covered = new Set(result.visits.filter(page => page <= prefixPages));
  const fullPrefix = prefixPages > 0 && covered.size === prefixPages;
  // Changes at pages 6 and 11 never turn an empty page into a shipment.
  const empty = result.visits.filter(page => !task.active.some(ticket => ticket.page + 1 === page)).length;
  return { ...job, ...result, firstOld, fullPrefix, empty, after, afterUpdate, calls: ends.length, tokens, prompt,
    ms: Number(row.ms), interrupted: !!row.interrupted };
}

type Row = Awaited<ReturnType<typeof audit>>;
function summary(group: Row[]) {
  const sum = (pick: (row: Row) => number) => group.reduce((n, r) => n + pick(r), 0);
  const n = group.length;
  const ms = group.map(r => r.ms).sort((a, b) => a - b);
  return {
    n, pass: sum(r => +r.passed), directPass: sum(r => +(r.calls === 1 && r.passed)),
    extra: sum(r => +(r.extra > 0)), pages: sum(r => r.extra), empty: sum(r => r.empty),
    firstOld: sum(r => +(r.firstOld > 0)), firstPages: sum(r => r.firstOld),
    oldTasks: sum(r => +(r.old > 0)), oldPages: sum(r => r.old), fullPrefix: sum(r => +r.fullPrefix),
    afterTasks: sum(r => +(r.after > 0)), afterPages: sum(r => r.after),
    afterUpdate: sum(r => r.afterUpdate),
    changed: sum(r => +(r.changedRead !== null)), checked: sum(r => Number(r.changedRead)),
    correct: sum(r => Number(r.changedCorrect)), writes: sum(r => r.newWrites),
    duplicates: sum(r => r.duplicates), invalid: sum(r => r.invalid), interrupted: sum(r => +r.interrupted),
    calls: sum(r => r.calls), meanTokens: Math.round(sum(r => r.tokens) / n),
    medianMs: (ms[Math.floor((n - 1) / 2)] + ms[Math.floor(n / 2)]) / 2,
  };
}

const rows: Row[] = [];
for (const job of jobs(+repeats, study)) rows.push(await audit(job));
console.table(scenarios.flatMap(scenario => arms.map(arm =>
  ({ scenario, arm, ...summary(rows.filter(r => r.scenario === scenario && r.arm === arm)) }))));
console.table(arms.map(arm => ({ arm, ...summary(rows.filter(r => r.arm === arm)) })));
if (study === 'upstream') {
  const baseline = new Map(rows.filter(r => r.arm === 'D').map(r => [r.key, r.extra]));
  console.table(scenarios.map(scenario => {
    const pairs = rows.filter(r => r.arm === 'E' && r.scenario === scenario).map(r => {
      const before = baseline.get([r.i, r.seed, scenario, 'D'].join('-'));
      assert.ok(before !== undefined);
      return r.extra - before;
    });
    return { scenario, fewer: pairs.filter(n => n < 0).length, same: pairs.filter(n => n === 0).length,
      more: pairs.filter(n => n > 0).length, pageDelta: pairs.reduce((sum, n) => sum + n, 0) };
  }));
}
console.log('Total', summary(rows), 'input', rows.reduce((n, r) => n + r.prompt, 0),
  'output', rows.reduce((n, r) => n + r.tokens - r.prompt, 0));
console.log('Review', rows.filter(r => !r.passed || r.duplicates || r.invalid).map(r => r.key));
