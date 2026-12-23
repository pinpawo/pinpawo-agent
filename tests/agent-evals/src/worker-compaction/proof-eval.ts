import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [, , tag, repeats = '3', study = 'wording'] = process.argv;
const searching = study === 'search';
if (searching || study === 'lookup') await import('./proof-lookup-hooks');
const { arms, cuts, loadDelivery } = await import('./proof-cases');
const { lookupViews, withEvidence } = await import('./proof-evidence');
const { followDelivery } = await import('./proof-supervisor');
const { digest } = await import('./supervisor-boundary');
const { traceSample } = await import('./trace');
const { events } = await import('./worker-crossing');
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 6);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0 && Number.isInteger(parallel) && parallel > 0 && parallel <= 10);
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
assert.equal(metadata.model, 'deepseek-v4.1-flash');
const dir = join('.eval-results', 'proof-' + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });
assert.ok(study === 'wording' || study === 'evidence' || study === 'lookup' || searching);
assert.equal(tag.startsWith('lookup'), study === 'lookup');
assert.equal(tag.startsWith('search'), searching);
if (searching) {
  const { execFileSync } = await import('node:child_process');
  execFileSync('rg', ['--version']);
}
const history = searching || study === 'lookup' ? await import('./proof-lookup') : undefined;
assert.equal(tag.startsWith('evidence'), study === 'evidence');
const samples = cuts.map(cut => {
  const sample = loadDelivery(cut);
  if (study === 'lookup') return lookupViews(sample);
  return study === 'evidence' ? withEvidence(sample, dir) : sample;
});
const queue = Array.from({ length: +repeats }, (_, i) => samples.flatMap((cut, index) =>
  arms.map((_, j) => {
    const arm = arms[(index + i + j) % arms.length];
    return { cut, arm, i, key: [index, cut.kind, i, arm].join('-') };
  }))).flat();

const schemas = new Map<boolean | string, string>();
const searchTools = { A: ['query_agent_messages'], B: ['query_agent_messages'],
  C: ['read_execution', 'search_execution'], D: ['search_execution'] };
async function run({ key, cut, arm, i }: typeof queue[number]) {
  const { source, profile, kind, seq } = cut;
  const file = join(dir, key + '.json');
  assert.equal(metadata.fingerprint, profile);
  const records = cut.variant(searching ? 'A' : arm);
  const input = digest(records);
  const identity = { key, kind, source, seq, profile, arm, i, input, original: digest(cut.variant('A')) };
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  if (saved) for (const [field, value] of Object.entries(identity)) assert.equal(saved[field], value);
  const enabled = searching || (study === 'lookup' && (arm === 'B' || arm === 'D'));
  const runDecision = () => followDelivery(model, records, cut.seed);
  const { trace, result } = saved ? { trace: saved.trace, result: saved } :
    await traceSample(dir, key, () => history && enabled
      ? history.withSearch(cut, searching ? arm : 'A', runDecision) : runDecision());
  assert.ok(trace && result.tools);
  if (history) assert.equal(result.historyAvailable, enabled, 'Missing or unexpected history tool');
  if (searching) assert.deepEqual(result.historyTools, searchTools[arm]);
  const schema = searching ? arm : enabled;
  if (!schemas.has(schema)) schemas.set(schema, result.tools);
  assert.equal(result.tools, schemas.get(schema));
  const log = events(dir, trace);
  const calls = log.filter(e => e.event === 'model.start');
  assert.ok(calls[0]?.messages && digest(calls[0].messages) === input);
  for (const call of calls) {
    assert.deepEqual(call.messages?.[0].content, records[0].content);
    const target = records.at(-2)!;
    const response = call.messages?.find(m => m.tool_call_id === target.tool_call_id);
    assert.equal(response?.content, target.content);
  }
  if (saved) return;
  const replies = log.filter(e => e.event === 'model.end').map(e => e.responses?.[0].content);
  const remarks = replies.slice(0, -1).filter(Boolean);
  writeFileSync(file, JSON.stringify({ ...identity, trace, model: metadata.model, calls: calls.length,
    remarks, ...result }), { flag: 'wx', mode: 0o600 });
  console.log(key, calls.length, result.selected.length);
}

console.log(metadata.model, dir, queue.length);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (queue.length) {
    const job = queue.shift()!;
    try {
      await run(job);
    } catch (error) {
      console.error(job.key, error instanceof Error ? error.name : 'Error',
        error instanceof assert.AssertionError ? error.stack?.match(/at .*proof-.*ts:\d+:\d+/)?.[0] : '');
      process.exitCode = 1;
    }
  }
}));
