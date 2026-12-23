// Run each arm in its own process. Only install.ts changes the graph, never
// the inputs, tool selection or model responses. Reuse a tag to resume.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RootBudget } from '../worker-compaction/stage';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const { resolveLlmGenerationReserveTokens } = await import('../../../../services/host/src/config/llmModelPresets');
const { createDecisionEvalModel, readResolvedProfile } = await import('../scripts/decision-eval-model');
const { runPetRoot } = await import('../worker-compaction/pet-root');
const { petObservation } = await import('../worker-compaction/pet-audit');
const { petHostContext } = await import('../worker-compaction/pet-host');
const { verifyPrompts } = await import('../worker-compaction/pet-prompts');
const { traceSample } = await import('../worker-compaction/trace');
const { events } = await import('../worker-compaction/worker-crossing');

const [, , tag, repeats = '2'] = process.argv;
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 2);
assert.match(process.env.EVIDENCE_LANE ?? '', /^[01]$/);
const arm = process.env.EVIDENCE_LANE === '1' ? 'B' : 'A';
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0 && Number.isInteger(parallel) && parallel > 0 && parallel <= 10);
const profileId = 'deepseek-v4-flash-wasu';
const { model, metadata } = createDecisionEvalModel({ profileId, role: 'subject' });
const { config } = readResolvedProfile(profileId, process.env);
assert.equal(metadata.model, 'deepseek-v4.1-flash');
assert.equal(config.modelProfileFingerprint, metadata.fingerprint);
assert.ok(config.contextWindowTokens);
const reserve = resolveLlmGenerationReserveTokens(config);
const normal: RootBudget = {
  contextWindowTokens: config.contextWindowTokens, generationReserveTokens: reserve,
  subagentContextWindowTokens: config.subagentContextWindowTokens ?? config.contextWindowTokens,
  subagentGenerationReserveTokens: reserve,
};
const context = await petHostContext();
const fingerprint = createHash('sha256').update(JSON.stringify(context));
for (const source of ['../worker-compaction/pet-root.ts', '../worker-compaction/fixture.ts',
  './install.ts', './publication.ts']) {
  fingerprint.update(readFileSync(new URL(source, import.meta.url)));
}
const inputs = fingerprint.digest('hex');
const dir = join('.eval-results', 'lane-' + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const scenarios = ['live', 'correction', 'gap'] as const;
const queue = Array.from({ length: +repeats }, (_, i) => scenarios.map(scenario =>
  ({ key: [scenario, i, arm].join('-'), arm, scenario, seed: 'pet-' + i }))).flat();

type Event = ReturnType<typeof events>[number] & {
  turn?: number; name?: string; input?: string; toolCallId?: string;
  output?: { status?: string; content?: string; messages?: { source?: string; content: unknown }[] };
};
function diagnostics(log: Event[]) {
  // Scripted prior turns are common fixtures, never billed as model calls.
  const starts = log.filter(e => e.turn === 2 && e.event === 'model.start');
  const ends = new Map(log.filter(e => e.event === 'model.end' || e.event === 'tool.end').map(e => [e.id, e]));
  const tokens = { input: 0, total: 0, missing: 0 };
  const publication: { seq: number; tool: unknown; batch: string[] }[] = [];
  for (const start of starts) {
    const end = ends.get(start.id);
    if (!end?.usage) tokens.missing++;
    else {
      tokens.input += end.usage.inputTokens;
      tokens.total += end.usage.totalTokens;
    }
    if (!end || start.role !== 'worker') continue;
    const batch = end.responses?.[0]?.tool_calls ?? [];
    for (const call of batch.filter(c => c.name === 'publish_evidence')) {
      publication.push({ seq: end.seq, tool: call.args.tool, batch: batch.map(c => c.name) });
    }
  }
  const tools = log.filter(e => e.turn === 2 && e.event === 'tool.start');
  const sources = tools.filter(e => e.name === 'register_shipment' || e.name === 'read_manifest');
  const queries = tools.filter(e => e.name === 'query_agent_messages');
  const hits = queries.filter(e => {
    const reply = ends.get(e.id)?.output;
    return reply?.content && reply.status !== 'error' && JSON.parse(reply.content).tool_records?.length;
  });
  const attempts = tools.filter(e => e.name === 'publish_evidence');
  const selections = attempts.flatMap(call => {
    const reply = ends.get(call.id)?.output;
    if (!reply?.content || reply.status === 'error') return [];
    const { selected, available } = JSON.parse(reply.content);
    return [{ seq: call.seq, selected, available }];
  });
  let writes = 0;
  const published: { seq: number; count: number; bytes: number }[] = [];
  for (const call of tools.filter(e => e.name === 'delegate_capability')) {
    const end = ends.get(call.id);
    if (!end) continue;
    for (const { source, content } of end.output?.messages ?? []) {
      if (source !== 'worker_publication' || typeof content !== 'string') continue;
      const record = JSON.parse(content);
      assert.ok(record.scope && Array.isArray(record.pairs));
      // Audit fidelity separately from task success. A repeated provider ID
      // in another delegation cannot by itself identify a result.
      for (const pair of record.pairs) {
        assert.ok(sources.some(source => {
          const receipt = ends.get(source.id);
          return source.seq > call.seq && receipt?.output && receipt.seq < end.seq && source.toolCallId === pair.call_id
            && source.name === pair.tool && receipt.output.content === pair.output && receipt.output.status === pair.status
            && JSON.stringify(JSON.parse(source.input!)) === JSON.stringify(pair.args);
        }), 'Unmatched publication');
        if (pair.tool === 'register_shipment') writes++;
      }
      published.push({ seq: end.seq, count: record.pairs.length, bytes: Buffer.byteLength(content) });
    }
  }
  const afterLookup = sources.filter(s => s.name === 'read_manifest' && s.seq > (queries[0]?.seq ?? Infinity)
    && ends.get(s.id)?.output?.content?.startsWith('随货附件')).length;
  return { tokens, publication, published, writes, afterLookup, pairs: published.reduce((n, p) => n + p.count, 0),
    sources: sources.length, attempts: attempts.length, selections,
    bytes: published.reduce((n, p) => n + p.bytes, 0),
    queries: queries.length, hits: hits.length };
}

async function sample(job: typeof queue[number]) {
  const { key, scenario, seed } = job;
  const file = join(dir, key + '.json');
  if (!existsSync(file)) {
    assert.notEqual(process.env.LANE_OFFLINE, '1', 'Missing offline sample ' + key);
    const started = Date.now();
    const { result, trace } = await traceSample(dir, key, () =>
      runPetRoot(scenario, seed, model, context, normal, normal));
    assert.ok(trace);
    writeFileSync(file, JSON.stringify({ ...job, model: metadata.model, inputs, profile: metadata.fingerprint,
      normal, ms: Date.now() - started, trace, result }), { flag: 'wx', mode: 0o600 });
  }
  const row = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(row.key === key && row.profile === metadata.fingerprint && row.inputs === inputs);
  assert.deepEqual(row.normal, normal);
  const log: Event[] = events(dir, row.trace);
  verifyPrompts(log.filter(e => e.turn === 2), 'A', context);
  const audit = petObservation(scenario, row.result, log);
  const stats = diagnostics(log);
  // Only the ledger, latest evidence and final content determine the outcome.
  const summary = { key, delivered: audit.ledgerAndDetails, fresh: audit.fresh, rereads: audit.rereads,
    duplicates: audit.duplicates.length, omitted: audit.missing.length, stale: audit.stale.length,
    interrupted: audit.interrupted, ...stats, ms: row.ms };
  console.log(JSON.stringify(summary));
  return summary;
}

console.log(metadata.model, arm, dir, queue.length, normal);
const rows: Awaited<ReturnType<typeof sample>>[] = [];
await Promise.all(Array.from({ length: parallel }, async () => {
  while (queue.length) {
    const job = queue.shift()!;
    try { rows.push(await sample(job)); }
    catch (error) {
      console.error(job.key, error instanceof Error ? error.name : 'Error');
      process.exitCode = 1;
    }
  }
}));
const sum = (f: (row: typeof rows[number]) => number | boolean) => rows.reduce((n, r) => n + Number(f(r)), 0);
console.log({ arm, n: rows.length, delivered: sum(r => r.delivered), fresh: sum(r => r.fresh === true),
  changed: sum(r => r.fresh !== null), rereads: sum(r => r.rereads), duplicates: sum(r => r.duplicates),
  omitted: sum(r => r.omitted), stale: sum(r => r.stale),
  attempts: sum(r => r.attempts), selectedSamples: sum(r => r.selections.some(s => s.selected > 0)),
  publishedSamples: sum(r => r.pairs > 0), pairs: sum(r => r.pairs),
  sources: sum(r => r.sources), publications: sum(r => r.published.length), bytes: sum(r => r.bytes),
  publishedWrites: sum(r => r.writes), readsAfterLookup: sum(r => r.afterLookup),
  empty: sum(r => r.selections.filter(s => s.selected === 0).length),
  queries: sum(r => r.queries), hits: sum(r => r.hits), input: sum(r => r.tokens.input),
  tokens: sum(r => r.tokens.total), missingUsage: sum(r => r.tokens.missing) });
