import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { arms, cuts, loadDelivery } from './proof-cases';
import { withEvidence } from './proof-evidence';
import { followDelivery } from './proof-supervisor';
import { digest } from './supervisor-boundary';
import { traceSample } from './trace';
import { events } from './worker-crossing';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const [, , tag, repeats = '3', study = 'wording'] = process.argv;
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 6);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0 && Number.isInteger(parallel) && parallel > 0 && parallel <= 10);
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
assert.equal(metadata.model, 'deepseek-v4.1-flash');
const dir = join('.eval-results', 'proof-' + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });
assert.ok(study === 'wording' || study === 'evidence');
assert.equal(tag.startsWith('evidence'), study === 'evidence');
const samples = cuts.map(cut => {
  const sample = loadDelivery(cut);
  return study === 'evidence' ? withEvidence(sample, dir) : sample;
});
const queue = Array.from({ length: +repeats }, (_, i) => samples.flatMap((cut, index) =>
  arms.map((_, j) => {
    const arm = arms[(index + i + j) % arms.length];
    return { cut, arm, i, key: [index, cut.kind, i, arm].join('-') };
  }))).flat();

let tools: string | undefined;
async function run({ key, cut, arm, i }: typeof queue[number]) {
  const { source, profile, kind, seq } = cut;
  const file = join(dir, key + '.json');
  assert.equal(metadata.fingerprint, profile);
  const records = cut.variant(arm);
  const input = digest(records);
  const identity = { key, kind, source, seq, profile, arm, i, input, original: digest(cut.variant('A')) };
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  if (saved) for (const [field, value] of Object.entries(identity)) assert.equal(saved[field], value);
  const { trace, result } = saved ? { trace: saved.trace, result: saved } :
    await traceSample(dir, key, () => followDelivery(model, records, cut.seed));
  assert.ok(trace && result.tools);
  tools ??= result.tools;
  assert.equal(result.tools, tools);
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
