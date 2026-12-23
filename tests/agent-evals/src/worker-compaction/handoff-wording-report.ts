// Offline, paired observations. The review file contains only anonymous IDs,
// never the private decision text. No tool sequence earns credit.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { arms, cuts, loadCut, replaceDelivery, workerInput } from './handoff-wording';
import { digest } from './supervisor-boundary';
import { events } from './worker-crossing';

const [, , tag, repeats = '5', review] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0);
const root = join('.eval-results', 'worker-handoff-' + tag);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const rows = cuts.flatMap(cut => {
  const source = loadCut(cut, process.env.HANDOFF_TRACES);
  // Only the new receipt was requested in the last live assignment.
  const evidence = source.workerMessages.filter(m => cut.id !== 'finished' || m.name === 'register_shipment');
  const ids = new Set(evidence.flatMap(m => m.content.match(/(?:REC|PROOF)-[A-F0-9]{8}/g) ?? []));
  assert.ok(ids.size > 0);
  return arms.flatMap(arm => Array.from({ length: +repeats }, (_, i) => {
    const key = [i, cut.id, arm].join('-');
    const input = digest(workerInput(source.workerMessages, arm));
    function read(phase: string, expected: string) {
      const dir = join(root, phase);
      const row = JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
      assert.ok(row.key === key && row.input === input && row.profile === source.profile && row.expected === expected);
      const log = events(dir, row.trace);
      const first = log.find(e => e.event === 'model.start');
      assert.ok(first?.messages && digest(first.messages) === expected);
      if (phase === 'worker') assert.equal(log.find(e => e.event === 'model.end')?.responses?.[0].content, row.text);
      return row;
    }
    const w = read('worker', input);
    const s = read('supervisor', digest(replaceDelivery(source.supervisorMessages, source.delegation, w.text)));
    return { arm, id: hash(key).slice(0, 5), cut: cut.id, input, worker: w.text, supervisor: s.text,
      selected: s.selected, plan: s.plan, calls: s.calls, missingId: [...ids].some(id => !w.text.includes(id)) };
  }));
}).sort((a, b) => a.id.localeCompare(b.id));

const ids = new Set(rows.map(r => r.id));
assert.equal(ids.size, rows.length);
const cohort = hash(JSON.stringify(rows));
console.log('Cohort', cohort, 'pairs', rows.length, 'Supervisor requests', rows.reduce((n, r) => n + r.calls, 0));
if (!review) {
  const blind = rows.map(({ id, cut, worker, supervisor, selected, plan }) =>
    JSON.stringify({ id, cut, worker, supervisor, selected, plan }));
  writeFileSync(join(root, 'review.jsonl'), blind.join('\n') + '\n', { mode: 0o600 });
} else {
  const labels = JSON.parse(readFileSync(review, 'utf8'));
  assert.equal(labels.cohort, cohort, 'Re-annotate this run before using semantic labels');
  const metrics = ['todo', 'offer', 'missing', 'overclaim', 'conflict', 'dropped'] as const;
  for (const name of metrics) {
    const set = new Set<string>(labels[name]);
    assert.equal(set.size, labels[name].length);
    for (const id of set) assert.ok(ids.has(id));
  }
  assert.ok(labels.todo.every((id: string) => !labels.offer.includes(id)));
  console.table(['all', ...cuts.map(c => c.id)].flatMap(cut => arms.map(arm => {
    const group = rows.filter(r => r.arm === arm && (cut === 'all' || r.cut === cut));
    const selected = group.filter(r => r.selected.length);
    const count = (name: typeof metrics[number]) => group.filter(r => labels[name].includes(r.id)).length;
    return { cut, arm, pairs: group.length, ...Object.fromEntries(metrics.map(name => [name, count(name)])),
      missingId: group.filter(r => r.missingId).length, selected: selected.length,
      withConflict: selected.filter(r => labels.conflict.includes(r.id)).length };
  })));
}
