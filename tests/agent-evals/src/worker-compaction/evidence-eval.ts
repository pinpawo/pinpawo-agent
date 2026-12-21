import './eval';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { briefPrompt, continuationNote, evidenceArms, evidenceCases, tailPages, type EvidenceArm, type EvidenceCase } from './evidence-prompts';
import type { Snapshot } from './paired';
import { factPrompts, verifiedPrompt } from './prompts';

const { probeCarry } = await import('./carry-replay');
const { traceSample } = await import('./trace');
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const { positionals: [tag, repeats = '6', replayFrom], values: { supplement, baseline } } = parseArgs({
  allowPositionals: true, options: { supplement: { type: 'boolean' }, baseline: { type: 'boolean' } },
});
assert.ok(!supplement || !baseline);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
if (replayFrom) assert.match(replayFrom, /^[a-z0-9_-]+$/i);
const concurrency = Number(process.env.EVAL_CONCURRENCY ?? 8);
assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 10);
assert.ok(Number.isInteger(+repeats) && +repeats > 0);
const dir = join('.eval-results', 'worker-evidence-' + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const jobs: (() => Promise<void>)[] = [];
// Generate only the reference traces required by task-eval on a clean checkout.
const arms: EvidenceArm[] = baseline ? ['F'] : Object.keys(evidenceArms) as EvidenceArm[];

// Share only the first cut within a summarizer treatment. All later decisions
// and compressions run independently. Never give the summarizer a future edit.
for (let i = 0; i < +repeats; i++) {
  for (const verified of [false, true]) for (const first of ['done', 'partial'] as const) {
    if (verified && baseline) continue;
    const snapshot: Snapshot = {};
    const template = verified ? verifiedPrompt : factPrompts.direct;
    const variants = arms.filter(a => evidenceArms[a].verified === verified);
    const replay = verified ? undefined : replayFrom;
    const source = [i, variants[0], first].join('-');
    if (replay) {
      const saved = JSON.parse(readFileSync(join('.eval-results', 'worker-progress-' + replay, source + '.json'), 'utf8'));
      assert.equal(saved.profile, metadata.fingerprint);
      assert.equal(saved.prompt, digest(template));
      snapshot.digest = saved.result.digest;
      snapshot.summary = Promise.resolve(saved.result.summary);
    }
    async function run(arm: EvidenceArm, scenario: EvidenceCase) {
      const key = [i, arm, scenario].join('-');
      const file = join(dir, key + '.json');
      const config = digest(JSON.stringify([template, briefPrompt, continuationNote, evidenceArms[arm], replay]));
      if (existsSync(file)) {
        const saved = JSON.parse(readFileSync(file, 'utf8'));
        assert.equal(saved.profile, metadata.fingerprint);
        assert.equal(saved.config, config);
        snapshot.digest ??= saved.result.digest;
        snapshot.summary ??= Promise.resolve(saved.result.summary);
        assert.equal(saved.result.digest, snapshot.digest);
        assert.equal(saved.result.summary, await snapshot.summary);
        return;
      }
      const changed = scenario === 'correction' || scenario === 'gap' || scenario === 'implicit';
      const revision = changed ? scenario : undefined;
      const tail = scenario === 'middle' || scenario === 'end';
      const lastPage = tail ? tailPages[scenario] : undefined;
      const history = changed ? 'partial' : tail ? 'done' : scenario;
      const twoCuts = scenario === 'current' || scenario === 'late';
      const execute = () => probeCarry('carry-' + i, history, 'tail', model, snapshot, 13000, template,
        { arm: 'F', twoCuts, askAttribution: twoCuts, revision, lastPage, evidenceArm: arm });
      const reused = replay ? replay + '/' + source : key === source ? undefined : source;
      const { result, trace } = await traceSample(dir, key, execute, undefined, reused);
      assert.ok(trace);
      const sample = { i, arm, scenario, trace, result: { ...result, scenario },
        config, prompt: digest(template), replay, model: metadata.model, profile: metadata.fingerprint };
      writeFileSync(file, JSON.stringify(sample), { flag: 'wx', mode: 0o600 });
      console.log(key, result.secondStatus, 'pass', result.passed, 'reads', result.nextReads - (twoCuts ? 10 : 0));
    }
    const schedule = () => {
      for (const scenario of evidenceCases) {
        if (supplement && scenario !== 'implicit') continue;
        if ((first === 'done') !== (scenario === 'done')) continue;
        for (let j = 0; j < variants.length; j++) {
          const arm = variants[(i + j) % variants.length];
          if (!replay && arm === variants[0] && scenario === first) continue;
          jobs.push(() => run(arm, scenario));
        }
      }
      if (!baseline && !verified && first === 'done') {
        for (const s of Object.keys(tailPages) as (keyof typeof tailPages)[]) jobs.push(() => run('F', s));
      }
    };
    if (replay) schedule();
    else jobs.push(async () => { await run(variants[0], first); schedule(); });
  }
}
console.log(metadata.model, dir, repeats, 'seeds');
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (jobs.length) {
    try { await jobs.shift()!(); }
    catch (error) {
      console.error(error instanceof Error ? error.name + ' ' + error.message.slice(0, 180) : 'Evaluation error');
      process.exitCode = 1;
    }
  }
}));
