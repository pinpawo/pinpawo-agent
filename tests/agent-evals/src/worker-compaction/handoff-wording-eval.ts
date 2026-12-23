import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDecisionEvalModel } from '../scripts/decision-eval-model';
import { fixture } from './fixture';
import { arms, cuts, loadCut, replaceDelivery, workerInput, type Arm } from './handoff-wording';
import { digest } from './supervisor-boundary';
import { traceSample } from './trace';
import { events } from './worker-crossing';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [, , tag, repeats = '5', phase = 'worker'] = process.argv;
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 6);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(phase === 'worker' || phase === 'supervisor');
assert.ok(Number.isInteger(+repeats) && +repeats > 0 && Number.isInteger(parallel) && parallel > 0 && parallel <= 10);

const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
assert.equal(metadata.model, 'deepseek-v4.1-flash');
const root = join('.eval-results', 'worker-handoff-' + tag);
const dir = join(root, phase);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const sources = cuts.map(cut => {
  const source = loadCut(cut, process.env.HANDOFF_TRACES);
  assert.equal(metadata.fingerprint, source.profile);
  const task = fixture('multi', source.seed);
  assert.deepEqual(task.tools.map(t => t.name), ['read_manifest', 'register_shipment']);
  assert.equal(digest(workerInput(source.workerMessages, 'A')), digest(source.workerMessages));
  assert.equal(new Set(arms.map(arm => digest(workerInput(source.workerMessages, arm)))).size, arms.length);
  return { ...source, task };
});

async function sample(i: number, arm: Arm, source: typeof sources[number]) {
  const key = [i, source.id, arm].join('-');
  const file = join(dir, key + '.json');
  const worker = workerInput(source.workerMessages, arm);
  const input = digest(worker);
  const profile = metadata.fingerprint;
  const read = (path: string) => {
    const row = JSON.parse(readFileSync(path, 'utf8'));
    assert.ok(row.key === key && row.profile === profile && row.input === input);
    return row;
  };
  const pair = phase === 'supervisor' ? read(join(root, 'worker', key + '.json')) : undefined;
  const messages = pair && replaceDelivery(source.supervisorMessages, source.delegation, pair.text);
  const expected = messages ? digest(messages) : input;
  if (existsSync(file)) {
    assert.equal(read(file).expected, expected);
    return;
  }
  const start = Date.now();
  const { trace, result } = await traceSample(dir, key, async () => {
    if (messages) {
      const { follow } = await import('./handoff-supervisor');
      return follow(model, messages, source.task);
    }
    const bound = model.bindTools!(source.task.tools, { tool_choice: 'none' });
    const answer = await bound.invoke(worker, { signal: AbortSignal.timeout(120_000) });
    return { text: answer.text };
  });
  const ms = Date.now() - start;
  assert.ok(trace);
  const log = events(dir, trace);
  const starts = log.filter(e => e.event === 'model.start');
  const ends = log.filter(e => e.event === 'model.end');
  assert.ok(starts[0]?.messages && starts.length === ends.length);
  assert.equal(digest(starts[0].messages), expected);
  if (!messages) assert.ok(starts.length === 1 && !log.some(e => e.event.startsWith('tool.')));
  const tokens = ends.reduce((sum, e) => sum + (e.usage?.totalTokens ?? 0), 0);
  const row = { key, i, arm, cut: source.id, model: metadata.model, profile, input, expected,
    trace, ms, tokens, calls: starts.length, ...result };
  writeFileSync(file, JSON.stringify(row), { mode: 0o600, flag: 'wx' });
  console.log(key, starts.length, tokens, ms);
}

const jobs = Array.from({ length: +repeats }, (_, i) => sources.flatMap((source, k) =>
  arms.map((_, j) => ({ i, source, arm: arms[(i + j + k) % arms.length] })))).flat();
console.log(metadata.model, dir, jobs.length);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (jobs.length) {
    const { i, arm, source } = jobs.shift()!;
    try {
      await sample(i, arm, source);
    } catch (error) {
      console.error(i, source.id, arm, error instanceof Error ? error.name : 'Error');
      process.exitCode = 1;
    }
  }
}));
for (const { task } of sources) {
  assert.deepEqual(task.score('').effects, []);
  assert.deepEqual(task.score('').visits, []);
}
