import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { createDecisionEvalModel } from '../scripts/decision-eval-model';
import { fixture } from './fixture';
import { traceSample } from './trace';
import { restore } from './worker-view-replay';
import { arms, classify, singleInput, type Arm } from './worker-single';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [, , tag, repeats = '80'] = process.argv;
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 6);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0 && Number.isInteger(parallel) && parallel > 0 && parallel <= 10);

type Recorded = Parameters<typeof restore>[0];
type Event = {
  event: string; id: string; role?: string; messages?: Recorded[]; responses?: Recorded[];
  usage?: { inputTokens: number; outputTokens: number };
};
function events(root: string, file: string): Event[] {
  return readFileSync(join(root, file), 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

const root = process.env.SINGLE_TRACES ?? '.eval-results/worker-view-upstream-confirm';
const source = JSON.parse(readFileSync(join(root, '10-late-production.json'), 'utf8'));
const original = events(root, source.trace);
const start = original.find(e => e.event === 'model.start' && e.role === 'worker');
assert.ok(start?.messages && start.messages.length === 26 && start.messages[5].source === 'delegation_briefing');
const captured = start.messages;
assert.ok(source.scenario === 'late' && source.arm === 'production');
const task = fixture('multi', 'live-1');
assert.equal(captured[1].content, task.objective);
assert.ok(captured[4].name === 'delegate_capability' && captured[5].content.includes(task.cursors[1]));
assert.deepEqual(captured.slice(6).flatMap(m => m.tool_calls?.map(c => c.args.cursor) ?? []), task.cursors.slice(1));
assert.deepEqual(task.tools.map(t => t.name), ['read_manifest', 'register_shipment']);
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
assert.equal(metadata.fingerprint, source.profile);
assert.equal(metadata.model, source.model);
const bound = model.bindTools!(task.tools, { tool_choice: undefined });
const dir = join('.eval-results', 'worker-single-' + tag);
mkdirSync('.eval-results', { recursive: true, mode: 0o700 });
mkdirSync(dir, { mode: 0o700 });

async function sample(i: number, arm: Arm) {
  const key = i + '-' + arm;
  const input = singleInput(captured.map(restore), arm);
  const expected = [{ ...captured[0], content: input[0].text }, ...captured.slice(1)];
  const { trace, result } = await traceSample(dir, key, async () => {
    const answer = await bound.invoke(input, { signal: AbortSignal.timeout(120_000) });
    return classify(answer, task.cursors);
  });
  assert.ok(trace);
  const rows = events(dir, trace);
  const starts = rows.filter(e => e.event === 'model.start');
  const ends = rows.filter(e => e.event === 'model.end');
  assert.ok(starts.length === 1 && ends.length === 1 && starts[0].id === ends[0].id);
  assert.ok(isDeepStrictEqual(starts[0].messages, expected), 'Worker input drifted');
  assert.ok(!rows.some(e => e.event.startsWith('tool.')));
  const row = { i, arm, source: source.key, model: metadata.model, profile: metadata.fingerprint,
    trace, usage: ends[0].usage, ...result };
  writeFileSync(join(dir, key + '.json'), JSON.stringify(row), { mode: 0o600, flag: 'wx' });
  console.log(key, result.decision, result.writes, result.pages);
}

// Rotate the order within each repetition. No answer enters the next request.
const jobs = Array.from({ length: +repeats }, (_, i) =>
  arms.map((_, j) => ({ i, arm: arms[(i + j) % arms.length] }))).flat();
console.log(metadata.model, dir, jobs.length);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (jobs.length) {
    const { i, arm } = jobs.shift()!;
    try {
      await sample(i, arm);
    } catch (error) {
      console.error(i, arm, error instanceof Error ? error.name : 'Error');
      process.exitCode = 1;
    }
  }
}));
assert.deepEqual(task.score('').effects, []);
assert.deepEqual(task.score('').visits, []);
