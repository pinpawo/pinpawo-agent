import './eval';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Chain, Outcome, Policy } from './locations';

const { digest, locate, locationPrompts, revisions, unnumbered } = await import('./locations');
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const [, , tag, repeat = '6'] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 6);
assert.ok(Number.isInteger(parallel) && parallel > 0 && parallel <= 10);
assert.ok(Number.isInteger(+repeat) && +repeat > 0);
const directory = join('.eval-results', 'worker-locations-' + tag);
mkdirSync(directory, { recursive: true, mode: 0o700 });
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const jobs: (() => Promise<void>)[] = [];
for (let i = 0; i < +repeat; i++) {
  const policies = Object.keys(locationPrompts) as Policy[];
  for (const policy of policies.slice(i % 3).concat(policies.slice(0, i % 3))) jobs.push(async () => {
    let chain: Chain = [];
    const prompt = digest(locationPrompts[policy]);
    for (const revision of revisions) {
      const name = [i, policy, revision].join('-');
      const file = join(directory, name + '.json');
      if (existsSync(file)) {
        const saved = JSON.parse(readFileSync(file, 'utf8'));
        assert.equal(saved.profile, metadata.fingerprint);
        assert.equal(saved.prompt, prompt);
        if (chain.length) assert.deepEqual(chain, saved.chain);
        chain = saved.chain;
        continue;
      }
      let outcome: Outcome;
      try {
        outcome = await locate(i, policy, revision, model, chain);
        const counts = outcome.usage.map(u => u.stage);
        assert.equal(counts.filter(s => s === 'history').length, revision === 'stable' ? 3 : 0, 'missing summary usage');
        assert.ok(outcome.status !== 'returned' || counts.includes('worker'), 'missing continuation usage');
      } catch (error) {
        console.error(name, error instanceof Error ? error.name + ' ' + error.message.slice(0, 180) : 'Unknown error');
        process.exitCode = 1;
        return;
      }
      writeFileSync(file, JSON.stringify({ ...outcome, chain, prompt, profile: metadata.fingerprint, model: metadata.model }),
        { flag: 'wx', mode: 0o600 });
      console.log(name, outcome.status, 'reads', outcome.reads.length, 'tokens',
        outcome.usage.reduce((n, u) => n + u.input + u.output, 0));
    }
    const file = join(directory, [i, policy, 'control'].join('-') + '.json');
    if (!existsSync(file)) {
      const row = await unnumbered(i, policy, model);
      writeFileSync(file, JSON.stringify({ ...row, prompt, profile: metadata.fingerprint, model: metadata.model }),
        { flag: 'wx', mode: 0o600 });
      console.log(i, policy, 'control', row.tokens?.totalTokens);
    }
  });
}
console.log(metadata.model, directory, jobs.length);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (jobs.length) await jobs.shift()!();
}));
