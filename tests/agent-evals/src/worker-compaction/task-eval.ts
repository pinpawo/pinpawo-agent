import './eval';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { evidenceCases } from './evidence-prompts';
import { factPrompts } from './prompts';
import { digest, taskGoals, type Recap, type TaskArm } from './task-view';

const { probeCarry } = await import('./carry-replay');
const { traceSample } = await import('./trace');
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const [, , tag, repeat = '6', source = 'checks01'] = process.argv;
for (const label of [tag, source]) assert.match(label ?? '', /^[a-z0-9_-]+$/i);
const concurrency = Number(process.env.EVAL_CONCURRENCY ?? 8);
assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 10);
assert.ok(Number.isInteger(+repeat) && +repeat > 0);
const dir = join('.eval-results', 'worker-task-' + tag);
const original = join('.eval-results', 'worker-evidence-' + source);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const prompt = digest(factPrompts.direct);
const arms = Object.keys(taskGoals) as TaskArm[];
const jobs: (() => Promise<void>)[] = [];

// Only the two setup recaps from the matching F sample may be replayed.
// Never use an answer, action or future summary from a different trajectory.
function setupRecaps(trace: string): Recap[] {
  const rows = readFileSync(join(original, trace), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const first = rows.find(e => e.role === 'worker').seq;
  return rows.filter(e => e.turn === 2 && e.seq < first && e.role === 'summary').map(e => {
    const end = rows.find(r => r.id === e.id && r.event === 'model.end' && r.seq < first);
    assert.ok(end && e.messages.length === 1 && end.responses.length === 1);
    return { input: e.messages[0].content, output: end.responses[0].content };
  });
}

for (let i = 0; i < +repeat; i++) {
  for (const [offset, scenario] of evidenceCases.entries()) {
    const base = [i, 'F', scenario].join('-');
    const saved = JSON.parse(readFileSync(join(original, base + '.json'), 'utf8'));
    assert.equal(saved.profile, metadata.fingerprint);
    assert.equal(saved.prompt, prompt);
    assert.deepEqual([saved.i, saved.arm, saved.scenario], [i, 'F', scenario]);
    const snapshot = { digest: saved.result.digest, summary: Promise.resolve(saved.result.summary) };
    const twoCuts = scenario === 'current' || scenario === 'late';
    const recaps = twoCuts ? setupRecaps(saved.trace) : [];
    assert.equal(recaps.length, twoCuts ? 2 : 0);
    const changed = scenario === 'correction' || scenario === 'gap' || scenario === 'implicit';
    let paired: string | undefined;
    for (let j = 0; j < arms.length; j++) {
      const arm = arms[(i + offset + j) % arms.length];
      const task = taskGoals[arm];
      const key = [i, arm, scenario].join('-');
      const file = join(dir, key + '.json');
      const config = digest(JSON.stringify([prompt, task, source]));
      const frozen = digest(JSON.stringify([saved.result.digest, saved.result.summary, recaps]));
      jobs.push(async () => {
        if (existsSync(file)) {
          const cache = JSON.parse(readFileSync(file, 'utf8'));
          assert.deepEqual([cache.profile, cache.config, cache.frozen], [metadata.fingerprint, config, frozen]);
          paired ??= cache.input;
          assert.equal(cache.input, paired);
          return;
        }
        const execute = () => probeCarry('carry-' + i, changed ? 'partial' : scenario, 'tail', model, snapshot,
          13000, factPrompts.direct, { arm: 'F', twoCuts, askAttribution: twoCuts,
            revision: changed ? scenario : undefined, task: { arm, recaps } });
        const { result, trace } = await traceSample(dir, key, execute, undefined, source + '/' + base);
        const { taskInput: input, ...row } = result;
        assert.ok(trace && input);
        paired ??= input;
        assert.equal(input, paired, 'First Worker input differs outside task');
        const sample = { i, arm, scenario, task, input, frozen, config, trace, result: { ...row, scenario },
          source, prompt, model: metadata.model, profile: metadata.fingerprint };
        writeFileSync(file, JSON.stringify(sample), { flag: 'wx', mode: 0o600 });
        console.log(key, row.secondStatus, 'pass', row.passed, 'reads', row.nextReads - (twoCuts ? 10 : 0));
      });
    }
  }
}
console.log(metadata.model, dir, jobs.length, 'samples');
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (jobs.length) {
    try { await jobs.shift()!(); }
    catch (error) {
      console.error(error instanceof Error ? error.name + ' ' + error.message.slice(0, 180) : 'Evaluation error');
      process.exitCode = 1;
    }
  }
}));
