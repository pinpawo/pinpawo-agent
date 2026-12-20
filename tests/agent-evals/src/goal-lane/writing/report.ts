import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { write } from './trial';
import type { judge } from './judge';
import type { runCase } from '../../current-work/trial';

const dir = resolve(process.argv[2]);
const files = readdirSync(dir);
const read = (file: string) => JSON.parse(readFileSync(resolve(dir, file), 'utf8'));
type Header = { arm: 'A' | 'B' | 'C' | 'D'; suite: string; variant: string; scenario: string; repeat: number };
type Verdict = Awaited<ReturnType<typeof judge>>;
const arms = ['A', 'B', 'C', 'D'] as const;
const dimensions = ['background', 'current', 'retired', 'quality'] as const;
const counts = new Map<string, Set<string>>();
const rows = files.filter(f => /^(writing|replay)-/.test(f)).map(file => {
  const r: Header & Awaited<ReturnType<typeof write>> = read(file);
  const { arm, suite, scenario, variant, repeat, views } = r;
  const key = [suite, scenario, variant, repeat].join('/');
  const group = counts.get(key) ?? new Set<string>();
  counts.set(key, group);
  group.add(arm);
  const n = r.explicit ? 5 : 4;
  const selected = Array.from({ length: n }, (_, i) => i + 1);
  const limit = { A: 1, B: 1, C: 3, D: n }[arm];
  assert.ok(views.some(v => v.stage === 'entry'), file);
  for (const v of views) {
    if (v.stage === 'entry') {
      assert.equal(v.snapshot, arm === 'A', file);
      assert.equal(v.routes, arm !== 'A' ? 0 : variant === 'full' ? 4 : 1, file);
    }
    assert.deepEqual(v.goals, v.stage === 'entry' ? [] : selected.slice(v.stage === 'worker' ? -limit : -1), file);
    assert.equal(v.repeated, false, file);
  }
  const grade: Verdict | null = read('body-' + file).grade;
  const intent: { aligned: boolean; mentioned: boolean } | null =
    suite === 'writing' ? read('intent-' + file).grade : null;
  const saved = r.files.length === 1 && r.finished;
  if (saved) assert.ok(grade, 'Missing grade for ' + file);
  const named = saved && r.reply.includes(r.files[0].filename);
  const points = (d: keyof Omit<Verdict, 'notes'>) => grade?.[d].filter(Boolean).length ?? 0;
  const score = dimensions.reduce((total, d) => total + points(d), 0);
  return { ...r, key, saved, named, intent, points, score };
});
for (const [key, group] of counts) {
  const matched = rows.filter(r => r.key === key);
  assert.equal(group.size, key.startsWith('writing/') ? 4 : 3, key);
  assert.equal(new Set(matched.map(r => r.summaryHash)).size, 1, key);
  if (key.startsWith('replay/')) {
    assert.equal(new Set(matched.map(r => JSON.stringify([r.request, r.work.map(w => [w.task, w.briefing])]))).size, 1, key);
  }
}
for (const suite of ['writing', 'replay']) {
  const data = rows.filter(r => r.suite === suite);
  const groups = ['all', 'full', 'compact', ...new Set(data.map(r => r.scenario))];
  console.log(suite);
  console.table(groups.flatMap(group => arms.flatMap(arm => {
    const a = data.filter(r => r.arm === arm && [r.scenario, r.variant, 'all'].includes(group));
    if (!a.length) return [];
    const sum = (fn: (r: typeof a[number]) => number) => a.reduce((total, r) => total + fn(r), 0);
    return [{ arm, group, n: a.length, saved: a.filter(r => r.saved).length,
      ...(suite === 'writing' && { named: a.filter(r => r.named).length,
        explicit: a.filter(r => r.explicit).length,
        aligned: a.filter(r => r.explicit && r.intent?.aligned).length,
        mentioned: a.filter(r => r.explicit && r.intent?.mentioned).length,
        carried: a.filter(r => !r.explicit && r.route).length }),
      ...Object.fromEntries(dimensions.map(d => [d, sum(r => r.points(d))])),
      points: sum(r => r.score), perfect: a.filter(r => r.score === 8).length,
      workerChars: Math.round(sum(r => r.views.find(v => v.stage === 'worker')?.chars ?? 0) / a.length),
    }];
  })));
}
const flow: (Header & Awaited<ReturnType<typeof runCase>>)[] = files.filter(f => f.startsWith('flow-')).map(read);
const flowGroups = new Set(flow.map(r => [r.scenario, r.variant, r.repeat].join('/')));
assert.equal(flow.length, arms.length * flowGroups.size, 'Incomplete four-arm flow comparison');
console.table(arms.map(arm => {
  const a = flow.filter(t => t.arm === arm);
  const turns = a.flatMap(t => t.turns);
  return { arm, n: a.length, executed: a.filter(r => r.executed).length,
    withCodes: a.filter(r => r.executed && r.reported).length,
    omitted: turns.filter(t => t.execution.includes('omitted')).length,
    wrong: turns.filter(t => t.execution.some(e => ['duplicate', 'obsolete', 'outside-scope'].includes(e))).length };
}));
