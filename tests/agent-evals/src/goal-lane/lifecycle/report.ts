import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { getAgentMessageRunId } from '../../../../../packages/pet-agent/src/agent/messages';
import { scenarios } from './cases';
import { assertGrade, type GradeRecord } from './grading';
import { digest, experiments, goalMessages, prepare, schedules, type Arm, type Schedule } from './history';
import { variants, type trial } from './trial';

const series = process.argv[2];
assert.match(series ?? '', /^[a-z0-9_-]+$/i);
const dir = resolve('.eval-results', 'lifecycle-' + series);
const read = (file: string) => JSON.parse(readFileSync(resolve(dir, file + '.json'), 'utf8'));
const dimensions = ['background', 'current', 'retired', 'quality'] as const;
type Output = Awaited<ReturnType<typeof trial>> & {
  scenario: string; schedule: Schedule; repeat: number; arms: Arm[];
  summaryHash: string; key: string; fingerprint: string; model: string;
};
type Sample = Pick<Output, 'scenario' | 'schedule'> & {
  id: string; diagnostic: boolean; arm: Arm; saved: boolean; named: boolean; returned: boolean;
  points: number[]; total: number; first: Output['views'][number]; inputPerJob: number;
};
const samples: Sample[] = [];
const profiles = new Set<string>();
const judges = new Set<string>();
let unique = 0;
const baselines = new Map<string, string>();
for (const { scenario, spec, schedule, repeat, batch, arms, id } of experiments()) {
  const cache = schedule === 'full' ? null : read('summary-' + batch);
  const summaries = cache?.summaries ?? [];
  const { messages } = await prepare(spec, schedule, summaries);
  const common = new Set<string>(), prompts = new Set<string>();
  const groups = variants(spec, messages, arms);
  for (const group of groups) {
    const file = 'job-' + id + '-' + group.arms[0];
    const output: Output = read(file);
    const record: GradeRecord = read('grade-' + file);
    profiles.add(output.model + '/' + output.fingerprint);
    judges.add(record.model + '/' + record.fingerprint);
    assert.equal(output.key, digest([output.fingerprint, spec, schedule, repeat]), file);
    if (cache) assert.equal(cache.key, output.key);
    assert.equal(output.summaryHash, digest(summaries), file);
    assert.deepEqual([output.scenario, output.schedule, output.repeat, output.arms],
      [scenario, schedule, repeat, group.arms], file);
    assertGrade(spec, output.files, record);
    const first = output.views[0];
    const ids = goalMessages(group.messages).map(getAgentMessageRunId);
    if (spec.request !== '继续') ids.push('current');
    for (const view of output.views) {
      assert.equal(view.briefings, 1, file);
      assert.deepEqual(view.goals, ids, file);
    }
    if (group.arms.includes('all')) {
      if (batch === id) baselines.set(batch, first.hash);
      else assert.equal(first.hash, baselines.get(batch), 'Changed baseline in ' + id);
    }
    common.add(first.commonHash);
    prompts.add(first.hash);
    unique++;
    const saved = output.files.length === 1;
    const named = saved && output.delivery.includes(output.files[0].filename);
    const points = dimensions.map(d => record.grade?.[d].filter(Boolean).length ?? 0);
    const total = points.reduce((a, b) => a + b, 0);
    const inputPerJob = output.views.reduce((sum, view) => sum + (view.tokens ?? NaN), 0);
    for (const arm of output.arms) samples.push({
      id, diagnostic: id !== batch, arm, scenario, schedule, saved, named, returned: output.status === 'returned',
      points, total, first, inputPerJob,
    });
    if (!saved || !named || total !== 8 || output.status !== 'returned') {
      console.log(file, output.status, { saved, named, total }, record.grade?.notes);
    }
  }
  assert.equal(common.size, 1, 'Non-goal input differed in ' + batch);
  assert.equal(prompts.size, groups.length, 'Duplicate model input in ' + batch);
}
assert.equal(unique, readdirSync(dir).filter(n => /^job-.*\.json$/.test(n)).length);
assert.equal(profiles.size, 1);
assert.equal(judges.size, 1);
const all = new Map(samples.filter(s => s.arm === 'all').map(s => [s.id, s]));
console.log({ unique, primary: baselines.size, diagnostic: all.size - baselines.size });
const rows = ['main', ...Object.keys(schedules), ...Object.keys(scenarios), 'focus'].flatMap(group => {
  const subset = samples.filter(s => group === 'focus' ? s.diagnostic : !s.diagnostic && (
    group === 'main' ? s.schedule !== 'return' : s.schedule === group || s.scenario === group));
  return [...new Set(subset.map(s => s.arm))].map(arm => aggregate(group, arm, subset.filter(s => s.arm === arm)));
});
console.table(rows);

function aggregate(group: string, arm: Arm, subset: Sample[]) {
  const sum = (f: (s: Sample) => number) => subset.reduce((a, s) => a + f(s), 0);
  const contrast = subset.filter(s => all.get(s.id)!.first.hash !== s.first.hash)
    .map(s => Math.sign(s.total - all.get(s.id)!.total));
  return {
    group, arm, n: subset.length, saved: subset.filter(s => s.saved).length, returned: subset.filter(s => s.returned).length,
    named: subset.filter(s => s.named).length, perfect: subset.filter(s => s.total === 8).length,
    ...Object.fromEntries(dimensions.map((d, i) => [d, sum(s => s.points[i])])),
    total: sum(s => s.total), goals: sum(s => s.first.goals.length) / subset.length,
    firstInput: Math.round(sum(s => s.first.tokens ?? NaN) / subset.length),
    inputPerJob: Math.round(sum(s => s.inputPerJob) / subset.length),
    betterEqualWorse: [1, 0, -1].map(v => contrast.filter(x => x === v).length).join('/'),
  };
}
