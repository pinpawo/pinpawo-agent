import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { createDecisionEvalModel } from '../../scripts/decision-eval-model';
import { scenarios } from './cases';
import { digest, experiments, prepare } from './history';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [series] = process.argv.slice(2);
assert.match(series ?? '', /^[a-z0-9_-]+$/i);
const dir = resolve('.eval-results', 'lifecycle-' + series);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
console.log({ model: metadata.model, series });
await Promise.all(Object.keys(scenarios).map(async name => {
  for (const { scenario, id, batch, spec, schedule, repeat } of experiments()) {
    if (scenario !== name || schedule === 'full' || batch !== id) continue;
    const path = resolve(dir, 'summary-' + id + '.json');
    const key = digest([metadata.fingerprint, spec, schedule, repeat]);
    if (existsSync(path)) {
      assert.equal(JSON.parse(readFileSync(path, 'utf8')).key, key);
      continue;
    }
    try {
      const { summaries } = await prepare(spec, schedule, model);
      writeFileSync(path, JSON.stringify({ key, summaries }), { mode: 0o600, flag: 'wx' });
      console.log(id, summaries.map(s => s.summary.length));
    } catch (error) {
      console.error(id, error instanceof Error ? error.name : 'Unknown error');
      process.exitCode = 1;
    }
  }
}));
