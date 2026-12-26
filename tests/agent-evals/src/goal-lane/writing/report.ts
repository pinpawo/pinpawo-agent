import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { write } from './trial';
import type { judge } from './judge';
import type { runCase } from '../../current-work/trial';
import { scenarios } from '../cases';
import { checkViews, type observeTurn } from '../observe';
import { writingCases } from './cases';

const dir = resolve(process.argv[2]);
const files = readdirSync(dir);
assert.ok(files.some(f => /^(flow|writing|replay)-.*\.json$/.test(f)), 'No trials to score');
const read = (file: string) => JSON.parse(readFileSync(resolve(dir, file), 'utf8'));
type Header = {
  suite: string; variant: string; scenario: string; repeat: number;
  implementation: string; series: string; fingerprint: string;
};
type Verdict = Awaited<ReturnType<typeof judge>>;
const dimensions = ['background', 'current', 'retired', 'quality'] as const;

// A suite can run independently, but a missing compact or full run must not improve its score.
function samples<T>(suite: string, cases: string[]) {
  const rows = files.filter(f => f.startsWith(suite + '-') && f.endsWith('.json')).map(file => {
    const r: Header & T = read(file);
    assert.equal(r.implementation, 'production', file);
    assert.equal(r.suite, suite, file);
    assert.equal(file, [suite, r.scenario, r.variant, r.repeat].join('-') + '.json');
    return { ...r, file };
  });
  if (!rows.length) return rows;
  assert.equal(new Set(rows.map(r => JSON.stringify([r.series, r.fingerprint]))).size, 1, suite);
  const repeats = Math.max(...rows.map(r => r.repeat));
  assert.equal(rows.length, cases.length * 2 * repeats, 'Incomplete ' + suite);
  for (const row of rows) {
    assert.ok(cases.includes(row.scenario) && ['full', 'compact'].includes(row.variant), row.file);
    assert.ok(Number.isInteger(row.repeat) && row.repeat >= 1, row.file);
  }
  return rows;
}

type Flow = Awaited<ReturnType<typeof runCase>> & { trace: ReturnType<typeof observeTurn>[] };
const flow = samples<Flow>('flow', Object.keys(scenarios));
if (flow.length) {
  for (const row of flow) {
    assert.equal(row.trace.length, row.turns.length, row.file);
    row.trace.forEach(checkViews);
  }
  console.log('flow');
  console.table(['all', 'full', 'compact', ...Object.keys(scenarios)].map(group => {
    const data = flow.filter(r => [r.scenario, r.variant, 'all'].includes(group));
    const turns = data.flatMap(t => t.turns);
    return { group, n: data.length, executed: data.filter(r => r.executed).length,
      withCodes: data.filter(r => r.executed && r.reported).length,
      reused: data.flatMap(r => r.trace).filter(t => t.views.some(v => v.origin === 'previous')).length,
      omitted: turns.filter(t => t.execution.includes('omitted')).length,
      wrong: turns.filter(t => t.execution.some(e => ['duplicate', 'obsolete', 'outside-scope'].includes(e))).length };
  }));
}

for (const suite of ['writing', 'replay']) {
  const data = samples<Awaited<ReturnType<typeof write>>>(suite, Object.keys(writingCases)).map(r => {
    const { file, views } = r;
    const n = writingCases[r.scenario].history.length + Number(Boolean(r.explicit));
    const selected = Array.from({ length: n }, (_, i) => i + 1);
    assert.equal(!!r.summaryHash, r.variant === 'compact', file);
    assert.ok(views.some(v => v.stage === 'entry'), file);
    for (const v of views) {
      assert.ok(!v.snapshot && !v.routes && !v.repeated, file);
      assert.deepEqual(v.goals, v.stage === 'worker' ? selected : v.stage === 'supervisor' && r.explicit ? [n] : [], file);
    }
    const grade: Verdict | null = read('body-' + file).grade;
    const intent: { aligned: boolean; mentioned: boolean } | null =
      suite === 'writing' ? read('intent-' + file).grade : null;
    const saved = r.files.length === 1 && r.finished;
    if (saved) assert.ok(grade, 'Missing grade for ' + file);
    const named = saved && r.reply.includes(r.files[0].filename);
    const points = (d: keyof Omit<Verdict, 'notes'>) => grade?.[d].filter(Boolean).length ?? 0;
    const score = dimensions.reduce((total, d) => total + points(d), 0);
    return { ...r, saved, named, intent, points, score };
  });
  if (!data.length) continue;
  if (suite === 'replay') {
    for (const scenario of Object.keys(writingCases)) {
      const paired = data.filter(r => r.scenario === scenario);
      assert.equal(new Set(paired.map(r => JSON.stringify([r.explicit, r.work.map(w => [w.task, w.briefing])]))).size, 1, scenario);
    }
  }
  console.log(suite);
  console.table(['all', 'full', 'compact', ...Object.keys(writingCases)].map(group => {
    const a = data.filter(r => [r.scenario, r.variant, 'all'].includes(group));
    const sum = (fn: (r: typeof a[number]) => number) => a.reduce((total, r) => total + fn(r), 0);
    return { group, n: a.length, saved: a.filter(r => r.saved).length,
      ...(suite === 'writing' && { named: a.filter(r => r.named).length,
        explicit: a.filter(r => r.explicit).length,
        aligned: a.filter(r => r.explicit && r.intent?.aligned).length,
        mentioned: a.filter(r => r.explicit && r.intent?.mentioned).length,
        implicit: a.filter(r => !r.explicit && r.route).length }),
      ...Object.fromEntries(dimensions.map(d => [d, sum(r => r.points(d))])),
      points: sum(r => r.score), perfect: a.filter(r => r.score === 8).length,
      workerChars: Math.round(sum(r => r.views.find(v => v.stage === 'worker')?.chars ?? 0) / a.length),
    };
  }));
}
