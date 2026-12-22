// Run this same probe in two separate checkouts. No loader hooks or runtime substitutions.
// node --import tsx/esm src/worker-compaction/continuity-eval.ts <tag> [repeats] [cases...]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDecisionEvalModel } from '../scripts/decision-eval-model';
import { probeContinuity, scenarios } from './continuity-probe';
import { runStage } from './stage';
import { traceSample } from './trace';

const [, , tag, repeats = '3', ...selected] = process.argv;
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 4);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats >= 1 && Number.isInteger(parallel) && parallel >= 1 && parallel <= 10);
const cases = [...scenarios, 'live', 'autonomous'] as const;
for (const value of selected) assert.ok(cases.some(c => c === value));
if (!selected.length) selected.push(...scenarios);
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const dir = join('.eval-results', 'worker-continuity-' + tag);
mkdirSync('.eval-results', { recursive: true, mode: 0o700 });
mkdirSync(dir, { mode: 0o700 });

type Event = { role?: string; turn?: number; usage?: { totalTokens: number }; messages?: { content: unknown }[] };
const jobs: (() => Promise<void>)[] = [];
for (let i = 0; i < +repeats; i++) for (const scenario of cases) {
  if (!selected.includes(scenario)) continue;
  const key = scenario + '-' + i;
  jobs.push(async () => {
    const start = Date.now();
    try {
      const { result, trace } = await traceSample(dir, key, async () => {
        if (scenario !== 'live') return probeContinuity(scenario, key, model);
        // Optional autonomous run of the existing 11-page fixture. Ignore the
        // old adapter counters and measure the actual calls in the trace.
        const { thresholds, cuts, compacted, stops, ...live } = await runStage('native', 'multi', key, model);
        return live;
      });
      assert.ok(trace);
      const events: Event[] = readFileSync(join(dir, trace), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const first = result.effects[0];
      const resumed = events.find(e => e.role === 'worker' && e.turn === 2);
      const input = resumed?.messages?.map(m => m.content).join('\n');
      const stats = {
        summaries: events.filter(e => e.role === 'summary').length,
        tokens: events.reduce((sum, e) => sum + (e.usage?.totalTokens ?? 0), 0),
        elapsedMs: Date.now() - start,
        ...(first && 'code' in first && { receiptVisible: !!input?.includes(first.code),
          pathVisible: !!input?.includes(first.path) }),
      };
      writeFileSync(join(dir, key + '.json'), JSON.stringify({ key, revision, model: metadata.model,
        profile: metadata.fingerprint, trace, stats, result }), { mode: 0o600, flag: 'wx' });
      console.log(key, result.passed, 'duplicates', result.duplicates.length, 'missing', result.missing.length,
        JSON.stringify(stats));
    } catch (error) {
      console.error(key, error instanceof Error ? error.name + ' ' + error.message.slice(0, 180) : 'Evaluation error');
      process.exitCode = 1;
    }
  });
}
console.log(metadata.model, revision, dir, jobs.length);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (jobs.length) await jobs.shift()!();
}));
