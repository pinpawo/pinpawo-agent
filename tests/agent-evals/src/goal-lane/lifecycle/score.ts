import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createDecisionEvalModel } from '../../scripts/decision-eval-model';
import { judge } from '../writing/judge';
import { scenarios } from './cases';
import { assertGrade, gradeHashes, type GradeRecord } from './grading';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const series = process.argv[2];
if (process.argv.length !== 3 || !/^[a-z0-9_-]+$/i.test(series)) throw new Error('Expected a series name');
const concurrency = Number(process.env.GOAL_CONCURRENCY ?? 4);
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 10) throw new Error('Invalid concurrency');
const dir = resolve('.eval-results', 'lifecycle-' + series);
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'judge' });
const profile = { model: metadata.model, fingerprint: metadata.fingerprint };
const jobs = readdirSync(dir).filter(name => /^job-.*\.json$/.test(name)).flatMap(name => {
  const output = resolve(dir, 'grade-' + name);
  const { scenario, files }: { scenario: string; files: { filename: string; body: string }[] } =
    JSON.parse(readFileSync(resolve(dir, name), 'utf8'));
  const spec = scenarios[scenario];
  if (existsSync(output)) {
    const saved: GradeRecord = JSON.parse(readFileSync(output, 'utf8'));
    assertGrade(spec, files, saved);
    if (saved.fingerprint !== profile.fingerprint || saved.model !== profile.model) {
      throw new Error('Judge profile changed for ' + name);
    }
    return [];
  }
  return [{ name, output, spec, files }];
});

console.log({ model: profile.model, jobs: jobs.length });
async function run() {
  for (let job; (job = jobs.shift());) {
    const { name, output, spec, files } = job;
    const history = spec.history.map(([user, goal, reply]) => ({ user, goal: goal ?? '', reply }));
    let grade: GradeRecord['grade'] = null;
    if (files.length === 1) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          grade = await judge(model, { history, request: spec.request, criteria: spec.criteria }, files[0].body);
          break;
        } catch (error) {
          if (attempt === 3) console.error(name, error instanceof Error ? error.name : 'UnknownError');
        }
      }
      if (!grade) {
        process.exitCode = 2;
        continue;
      }
    }
    writeFileSync(output, JSON.stringify({ grade, ...profile, ...gradeHashes(spec, files) }),
      { mode: 0o600, flag: 'wx' });
  }
}
await Promise.all(Array.from({ length: concurrency }, run));
