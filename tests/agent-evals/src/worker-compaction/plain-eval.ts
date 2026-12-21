import './eval';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { plainOptions } from './plain-arms';
import { briefCase, handoffPrompt } from './brief';

const { replaySetup } = await import('./continuity');
const { probeCarry } = await import('./carry-replay');
const { traceSample } = await import('./trace');
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const { repeat, dir, arms, cases, paired, stress, baseline, brief: withBrief } = plainOptions();
const concurrency = Number(process.env.EVAL_CONCURRENCY ?? 8);
assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 10);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const jobs: (() => Promise<void>)[] = [];

// Group by the actual summary template, so the standalone D baseline stays independent.
const groups = paired ? [...new Set(arms.map(a => a.prompt))].map(p => arms.filter(a => a.prompt === p))
  : arms.map(a => [a]);
for (let i = 0; i < repeat; i++) {
  for (const [offset, scenario] of cases.entries()) {
    const { base, twoCuts: prepared } = briefCase('', scenario);
    const askSources = scenario === 'known' || scenario === 'mixed';
    const revision = scenario === 'mixed' ? 'implicit' :
      base === 'gap' || base === 'correction' || base === 'implicit' ? base : undefined;
    const proofPage = scenario === 'mixed' && i % 2 ? 11 : 6;
    const twoCuts = withBrief ? prepared : stress || scenario === 'current' || scenario === 'late';
    const history = askSources ? 'done' : scenario === 'interrupted' ? 'late' :
      base === 'done' || base === 'current' || base === 'late' ? base : 'partial';
    let digest: string | undefined;
    for (let j = 0; j < groups.length; j++) {
      const group = [...groups[(i + offset + j) % groups.length]];
      if ((i + offset) % 2) group.reverse();
      jobs.push(async () => {
        let source: { key: string; trace: string } | undefined;
        for (const { arm, policy, prompt, template, context } of group) {
          const key = [i, arm, scenario].join('-');
          const brief = withBrief ? briefCase(arm, scenario).brief : undefined;
          const file = join(dir, key + '.json');
          // The follow-up control branches from this arm's "done" history before
          // any autonomous decision, changing only the request and unseen proof.
          if (baseline) {
            const prior = [i, arm, 'done'].join('-');
            const saved = JSON.parse(readFileSync(join(baseline, prior + '.json'), 'utf8'));
            assert.deepEqual([saved.profile, saved.prompt], [metadata.fingerprint, prompt]);
            source = { key: prior, trace: saved.trace };
          }
          const spec = [key, prompt, policy, history, twoCuts, ...(paired ? [context, source?.trace] : []),
            ...(askSources ? [proofPage] : []), ...(brief ? [brief, handoffPrompt] : [])];
          const config = createHash('sha256').update(JSON.stringify(spec)).digest('hex');
          if (existsSync(file)) {
            const saved = JSON.parse(readFileSync(file, 'utf8'));
            assert.deepEqual([saved.profile, saved.config], [metadata.fingerprint, config]);
            digest ??= saved.result.digest;
            assert.equal(saved.result.digest, digest);
            source = { key, trace: saved.trace };
            continue;
          }
          const setupSummary = source && replaySetup(join(baseline ?? dir, source.trace), source.key, twoCuts ? 4 : 2);
          // All variants use the same earlier F boundary markers in both model views.
          const execute = () => probeCarry('carry-' + i, history, policy, model, {}, 13000, template,
            { arm: 'F', twoCuts, brief, askAttribution: base === 'current' || scenario === 'late',
              revision, askSources, proofPage, taskContext: context, setupSummary,
              abortAfterWrite: scenario === 'interrupted' });
          const { result, trace } = await traceSample(dir, key, execute, undefined, source?.key);
          if (setupSummary) assert.equal(setupSummary.inputs.length, twoCuts ? 4 : 2);
          assert.ok(trace && result.digest);
          digest ??= result.digest;
          assert.equal(result.digest, digest);
          const sample = { i, arm, scenario, brief, trace, reusedFrom: source?.key, result: { ...result, scenario },
            config, prompt, model: metadata.model, profile: metadata.fingerprint };
          writeFileSync(file, JSON.stringify(sample), { flag: 'wx', mode: 0o600 });
          source = { key, trace };
          console.log(key, result.secondStatus, 'pass', result.passed, 'reads', result.nextReads - (twoCuts ? 10 : 0));
        }
      });
    }
  }
}
console.log(metadata.model, dir, repeat * cases.length * arms.length, 'samples');
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (jobs.length) {
    try { await jobs.shift()!(); }
    catch (error) {
      console.error(error instanceof Error ? error.name + ' ' + error.message.slice(0, 180) : 'Evaluation error');
      process.exitCode = 1;
    }
  }
}));
