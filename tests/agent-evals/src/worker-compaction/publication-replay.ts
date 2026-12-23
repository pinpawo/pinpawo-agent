import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setAgentMessageDelegationScope, type DelegationMessageScope } from '../../../../packages/pet-agent/src/agent/messages';
import { recordWorkerView, withWorkerViews } from '../../../../packages/pet-agent/src/agent/orchestrator/messageViews/workerRecords';
import { arms, cuts, loadDelivery } from './proof-cases';
import { executionRecords } from './proof-evidence';
import { followDelivery } from './proof-supervisor';
import { candidates, choose, type Receipt } from './publication';
import { digest } from './supervisor-boundary';
import { traceSample } from './trace';
import { events } from './worker-crossing';
import { restore } from './worker-view-replay';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const [, , tag, repeats = '2'] = process.argv;
assert.match(tag ?? '', /^lookup-pub[\w-]*$/);
const dir = join('.eval-results', 'proof-' + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
assert.equal(metadata.model, 'deepseek-v4.1-flash');
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 6);
assert.ok(Number.isInteger(+repeats) && +repeats > 0 && Number.isInteger(parallel) && parallel > 0 && parallel <= 10);
const samples = cuts.map(cut => {
  const sample = loadDelivery(cut);
  assert.equal(sample.profile, metadata.fingerprint);
  const records = sample.variant('A');
  const scopes = new Map<string, DelegationMessageScope>();
  for (const row of records) if (row.type === 'tool' && row.name === 'delegate_capability') {
    const scope = JSON.parse(row.content).delivery?.scope;
    if (scope) scopes.set(scope.delegationId, scope);
  }
  const visible = sample.visible.map(row => {
    const scope = row.delegationId && scopes.get(row.delegationId);
    return scope && row.name !== 'delegate_capability' ? setAgentMessageDelegationScope(restore(row), scope) : restore(row);
  });
  const scope = scopes.get(sample.id)!;
  const rows = candidates(visible, sample.id, scope.lane);
  // Independently reconcile candidate pairs against actual starts and results.
  assert.deepEqual(rows.map(r => [r.tool, r.args]), executionRecords(sample).flatMap(r =>
    r.pairs.map(p => [p.call.name, p.call.args])));
  return { sample, records, visible, scope, rows };
});
const queue = Array.from({ length: +repeats }, (_, i) => samples.map((data, index) => ({ data, i, index }))).flat();
const read = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const save = (f: string, data: object) => writeFileSync(f, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
async function run({ data, i, index }: typeof queue[number]) {
  const { sample, records, visible, scope, rows } = data;
  const { source, profile, kind, seq } = sample;
  const original = digest(records);
  const id = 'choice-' + index + '-' + i;
  const file = join(dir, id + '.json');
  if (!existsSync(file)) {
    const { result, trace } = await traceSample(dir, id, () => choose(model, visible, sample.original, rows));
    assert.ok(trace && events(dir, trace).filter(e => e.event === 'model.end' && e.usage?.totalTokens).length === 1);
    save(file, { source, profile, original, rows, ...result, trace });
  }
  const shared = read(file);
  assert.deepEqual([shared.original, shared.profile, shared.rows], [original, profile, rows]);
  // One independent choice per source and repeat shared by B and D.
  for (let j = 0; j < arms.length; j++) {
    const arm = arms[(index + i + j) % arms.length];
    const key = [index, kind, i, arm].join('-');
    const path = join(dir, key + '.json');
    const evidence: Receipt[] = arm === 'A' ? [] : arm === 'C' ? rows : shared.selected;
    const projected = structuredClone(records);
    const target = projected.at(-2)!;
    if (evidence.length) {
      const body = JSON.parse(target.content);
      assert.equal(body.delivery.text, sample.original);
      body.delivery.evidence = evidence;
      target.content = JSON.stringify(body);
    }
    const input = digest(projected);
    if (existsSync(path)) {
      const saved = read(path);
      assert.deepEqual([saved.input, saved.profile, saved.original], [input, profile, original]);
      continue;
    }
    const { result, trace } = await traceSample(dir, key, () => withWorkerViews(() => {
      if (arm !== 'B') recordWorkerView({ scope, messages: visible });
      return followDelivery(model, projected, sample.seed);
    }));
    assert.ok(trace && result.tools);
    assert.equal(result.historyAvailable, arm !== 'B');
    const log = events(dir, trace);
    const calls = log.filter(e => e.event === 'model.start');
    assert.equal(digest(calls[0].messages!), input);
    for (const e of calls) assert.equal(e.messages?.find(m => m.tool_call_id === target.tool_call_id)?.content, target.content);
    const remarks = log.filter(e => e.event === 'model.end').slice(0, -1).map(e => e.responses?.[0].content).filter(Boolean);
    save(path, { key, source, seq, profile, kind, arm, i, input, original, trace, model: metadata.model,
      calls: calls.length, remarks, ...result });
    console.log(key, calls.length, evidence.length);
  }
}
console.log(metadata.model, tag, queue.length * 4);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (queue.length) {
    const job = queue.shift()!;
    try { await run(job); } catch (e) {
      console.error(job.index, job.i, e instanceof Error ? e.name : 'Error',
        e instanceof Error ? e.stack?.match(/at .*publication-replay.ts:\d+:\d+/)?.[0] : '');
      process.exitCode = 1;
    }
  }
}));
