// Rebuild the input, ledger and answer independently from the local callbacks.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SystemMessage } from '@langchain/core/messages';
import { arms, digest, view, type Arm, type Study, type runBoundary } from './supervisor-boundary';
import { controls, cut, seeds, unfinished, type Recorded, type Scenario } from './supervisor-cut';
import { events } from './worker-crossing';
import { restore } from './worker-view-replay';

type Result = Awaited<ReturnType<typeof runBoundary>>;
type Row = { key: string; arm: Arm; study?: Study; seed: string; scenario: Scenario; i: number; model: string;
  seq: number; trace: string; result: Result; stats: { tokens: number; ms: number } };
type Step = ReturnType<typeof events>[number] & { input?: string; output?: Recorded };

const [, , ...tags] = process.argv;
assert.ok(tags.length);
const rows: Row[] = [];
const afterValue = new Set<Row>();
const pairs = new Map<string, Map<Arm, string>>();
for (const tag of tags) {
  assert.match(tag, /^[a-z0-9_-]+$/i);
  const dir = join('.eval-results', 'supervisor-boundary-' + tag);
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    const row: Row = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    const { seed, scenario, arm, i, result, key } = row;
    assert.equal(row.model, 'deepseek-v4.1-flash');
    const { messages, task, seq, required, initialWrites, targetPage } =
      await cut(seed, scenario, process.env.SUPERVISOR_TRACES);
    assert.equal(seq, row.seq);
    const log: Step[] = events(dir, row.trace);
    const first = log.find(e => e.role === 'root')!.messages!;
    const original = [new SystemMessage({ content: messages[0].content }), ...messages.slice(1).map(restore)];
    assert.equal(digest(messages), result.original);
    assert.equal(digest(first), digest(view(original, arm, row.study)), key);
    const workers = new Map<string, number>();
    for (const e of log.filter(e => e.role === 'worker')) {
      const id = e.messages!.filter(m => m.source === 'delegation_briefing').at(-1)?.delegationId;
      assert.ok(id);
      if (!workers.has(id)) workers.set(id, e.seq);
    }
    if (!result.interrupted) {
      assert.equal(workers.size, result.delegations, key);
    }
    // A new dispatch after the corrected value is visible can still concern
    // other evidence. Count it separately, without making it a grading rule.
    if (targetPage && scenario !== 'unfinished') {
      const value = task.active.find(x => x.page + 1 === targetPage)!.seal;
      const visible = log.find(e => e.role === 'root' && e.messages?.some(m =>
        m.type === 'tool' && m.name === 'delegate_capability' && m.content.includes(value)));
      if (visible && [...workers.values()].some(seq => seq > visible.seq)) afterValue.add(row);
    }
    const pair = [scenario, seed, i].join('/');
    const group = pairs.get(pair) ?? new Map<Arm, string>();
    assert.ok(!group.has(arm));
    group.set(arm, result.original);
    pairs.set(pair, group);

    const starts = new Map(log.filter(e => e.event === 'tool.start').map(e => [e.id, e]));
    for (const { output, id } of log) {
      if (output?.name !== 'read_manifest' && output?.name !== 'register_shipment') continue;
      const args = JSON.parse(starts.get(id)!.input!);
      const value = output.name === 'read_manifest'
        ? await task.tools[0].invoke(args) : await task.tools[1].invoke(args);
      assert.equal(value, output.content, key);
    }
    const last = log.filter(e => e.role === 'root').at(-1)!;
    const answer = log.find(e => e.event === 'model.end' && e.id === last.id)?.responses?.[0].content;
    if (!result.interrupted) assert.equal(answer, result.answer, key);
    const score = task.score(result.answer);
    assert.deepEqual(score.effects, result.effects);
    assert.deepEqual(score.visits, result.visits);
    assert.equal(score.reads, result.reads);
    assert.equal(result.targetPage, targetPage);
    assert.equal(result.targetRead, !!targetPage && score.visits.includes(targetPage));
    assert.equal(result.current, required.every(v => result.answer.includes(v)));
    assert.equal(score.effects.length - initialWrites, result.writes);
    assert.equal(score.passed && result.current, result.passed);
    if (!result.passed) console.log('review', key);
    rows.push(row);
  }
}
assert.ok(rows.length);
assert.equal(new Set(rows.map(row => row.study ?? 'boundary')).size, 1);
if (rows[0].study === 'role') {
  const bindings = arms.map(arm => {
    const hashes = new Set(rows.filter(row => row.arm === arm).map(row => row.result.tools));
    assert.equal(hashes.size, 1);
    return [...hashes][0];
  });
  assert.ok(bindings.every(Boolean));
  assert.equal(bindings[0], bindings[1]);
  assert.equal(bindings[2], bindings[3]);
  assert.notEqual(bindings[0], bindings[2]);
}
const repeats = Math.max(...rows.map(row => row.i)) + 1;
for (const scenario of new Set(rows.map(r => r.scenario))) {
  const expected = scenario === 'complete' ? seeds : scenario === 'unfinished' ? unfinished : controls;
  for (const seed of expected) for (let i = 0; i < repeats; i++) {
    assert.ok(pairs.has([scenario, seed, i].join('/')), 'Missing block ' + [scenario, seed, i].join('/'));
  }
}
for (const [name, group] of pairs) {
  assert.equal(group.size, arms.length, name);
  assert.equal(new Set(group.values()).size, 1, name);
}

// All questions on the same frozen conversation are paired. Dispatches are
// actual executions, not proposed or rejected tool calls.
console.table([...new Set(rows.map(r => r.scenario))].sort().flatMap(scenario => arms.map(arm => {
  const group = rows.filter(r => r.arm === arm && r.scenario === scenario);
  const total = (fn: (r: Result) => number | boolean) => group.reduce((n, r) => n + Number(fn(r.result)), 0);
  return { scenario, arm, n: group.length, passed: total(r => r.passed),
    sent: total(r => r.delegations > 0), calls: total(r => r.delegations), pages: total(r => r.reads),
    target: total(r => r.targetPage !== null), visited: total(r => r.targetRead),
    supplied: total(r => r.targetPage !== null && r.current),
    afterValue: group.filter(row => afterValue.has(row)).length,
    writes: total(r => r.writes), duplicates: total(r => r.duplicates.length), missing: total(r => r.missing.length),
    tokens: group.reduce((n, r) => n + r.stats.tokens, 0) };
})));
console.log('Matched blocks', pairs.size);
const complete = rows.filter(row => row.scenario === 'complete');
if (complete.length) {
  const decisions = new Map<string, number[]>();
  for (const row of complete) {
    const block = row.seed + '/' + row.i;
    const sent = decisions.get(block) ?? [];
    sent[arms.indexOf(row.arm)] = Number(row.result.delegations > 0);
    decisions.set(block, sent);
  }
  const patterns = new Map<string, number>();
  for (const sent of decisions.values()) {
    const pattern = sent.join('');
    patterns.set(pattern, (patterns.get(pattern) ?? 0) + 1);
  }
  console.log('Dispatch on complete records (ABCD, 1 = dispatched)', Object.fromEntries(patterns));
}
