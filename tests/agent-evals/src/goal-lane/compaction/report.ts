import assert from 'node:assert/strict';
import { AIMessage } from '@langchain/core/messages';
import { Script } from '../../queue-root-fixture';
import { digest, prepare } from '../lifecycle/history';
import { documentEvidence, rubric, type Manuscript, type DocumentGrade, type SummaryGrade } from './grading';
import { arms, manuscripts, matrix, store, type Chain } from './matrix';
import { prompts, type Arm } from './prompts';

const cache = store(process.argv[2]);
const profiles = new Set<string>(), judges = new Set<string>();
const shared = new Map<string, string>();
function same(key: string, value: string) {
  if (shared.has(key)) assert.equal(shared.get(key), value, key);
  else shared.set(key, value);
}
function verdict(id: string, source: unknown) {
  const record = cache.read('grade-' + id);
  assert.equal(record.input, digest(source), id);
  judges.add(record.fingerprint);
  return record.grade;
}
const points = (bits: boolean[]) => bits.filter(Boolean).length;
const mean = (values: number[]) => Math.round(values.reduce((a, b) => a + b, 0) / values.length);
const summaries: { arm: Arm; group: string; final: boolean; at: number; grade: SummaryGrade;
  reference: boolean; chars: number; output: number }[] = [];
const docs: { arm: Arm; group: string; primary: boolean; scenario: string; hit: boolean; saved: boolean;
  tokens: number; total: number; grade: DocumentGrade }[] = [];
for (const row of matrix()) {
  const { id, arm, batch, group, scenario, spec, schedule, file } = row;
  const chain = cache.read('chain-' + id);
  assert.equal(chain.key, row.key, id);
  profiles.add(chain.fingerprint);
  const data: Chain = chain;
  const script = new Script(data.summaries.map(s => new AIMessage(s.summary)));
  const replay = await prepare(spec, schedule, script);
  assert.deepEqual(replay.summaries, data.summaries);
  assert.equal(data.requests.length, data.summaries.length);
  for (const [i, { summary, at }] of data.summaries.entries()) {
    const [system, human] = script.inputs[i];
    const request = data.requests[i];
    assert.equal(request.system, digest(prompts[arm] ?? system.text));
    assert.equal(request.human, digest(human.text));
    // Only the previous summary may vary. The raw exchanges must match.
    const raw = i ? human.text.split('</context_summary>').at(-1)! : human.text;
    assert.ok(raw.trim());
    same(batch + '-' + at, digest(raw));
    const grade = verdict(id + '-' + at, [rubric(row, at), summary]);
    summaries.push({ arm, group, final: at === spec.history.length, at, grade, chars: summary.length,
      output: request.outputTokens ?? NaN, reference: Boolean(file && summary.includes(file.filename)) });
  }
  for (const job of manuscripts(row, data)) {
    const output = cache.read('worker-' + job.id);
    assert.equal(output.input, job.input, job.id);
    const w: Manuscript = output.result;
    const first = w.views[0];
    assert.ok(first.withoutSummaryHash);
    const dates = job.id.endsWith('-dates');
    const masked = job.id.includes('-masked');
    same('worker-' + batch + (dates ? '-dates' : ''), first.withoutSummaryHash);
    if (!masked && !dates) same('repeated-' + id, first.hash);
    const evidence = documentEvidence(job, w.files);
    const grade: DocumentGrade = verdict(evidence.id, evidence.input);
    const total = grade ? points([...grade.background, ...grade.current, ...grade.retired, ...grade.quality]) : 0;
    const saved = w.status === 'returned' && w.files.length === 1 && w.delivery.includes(w.files[0].filename);
    const hit = Boolean(file && w.reads.includes(file.filename));
    const primary = job.id === id;
    const subset = dates ? (masked ? 'maskedDates' : 'dates') : (masked ? 'masked' : group);
    docs.push({ arm, group: subset, primary, scenario, hit,
      saved, tokens: first.tokens ?? NaN, total, grade });
    if (!saved || total < 8) console.log(job.id, total, grade?.notes);
  }
}
assert.equal(profiles.size, 1);
assert.equal(judges.size, 1);
console.log({ summaries: summaries.length, documents: docs.length, saved: docs.filter(d => d.saved).length });
const groups = ['short', 'long', 'file'];
console.table(groups.flatMap(group => arms.flatMap(arm => [false, true].map(final => {
  const rows = summaries.filter(s => s.arm === arm && s.group === group && (!final || s.final));
  const count = (key: 'knowledge' | 'decisions' | 'state') => points(rows.flatMap(s => s.grade[key]));
  return { group, arm, stage: final ? 'final' : 'all', n: rows.length, knowledge: count('knowledge'),
    decisions: count('decisions'), state: count('state'), refs: rows.filter(s => s.reference).length,
    invented: rows.filter(s => s.grade.inventedFile).length,
    chars: mean(rows.map(s => s.chars)), output: mean(rows.map(s => s.output)) };
}))));
console.table([...groups, 'masked', 'manualDraws'].flatMap(group => arms.map(arm => {
  const rows = docs.filter(d => d.arm === arm && (group === 'manualDraws'
    ? d.scenario === 'manualReturn' && d.group === 'long'
    : d.group === group && (d.primary || group === 'masked')));
  return { group, arm, n: rows.length, points: rows.reduce((s, d) => s + d.total, 0),
    perfect: rows.filter(d => d.total === 8).length, read: rows.filter(d => d.hit).length,
    manualDefinition: rows.filter(d => d.scenario.startsWith('manual') && d.grade?.background[1]).length,
    input: mean(rows.map(d => d.tokens)) };
})));
if (cache.has('frozen-1-A-1')) {
  for (const arm of arms) {
    const grades = [1, 2].flatMap(repeat => [1, 2].map(draw => {
      const sample = cache.read(['frozen', repeat, arm, draw].join('-'));
      same('frozen-' + repeat, sample.request.human);
      same('original-' + repeat, sample.originalHash);
      return sample.grade as SummaryGrade;
    }));
    console.log('Frozen', arm, 'definition', grades.filter(g => g.knowledge[1]).length, '/', grades.length);
  }
}
for (const group of ['dates', 'maskedDates']) {
  const rows = docs.filter(d => d.group === group);
  console.log(group, { n: rows.length, read: rows.filter(d => d.hit).length,
    bothDates: rows.filter(d => d.grade?.background.every(Boolean)).length,
    current: points(rows.flatMap(d => d.grade?.current ?? [])),
    retired: points(rows.flatMap(d => d.grade?.retired ?? [])) });
}
