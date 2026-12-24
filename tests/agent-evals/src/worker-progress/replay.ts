// node --import tsx/esm src/worker-progress/replay.ts n1 2 all full [--offline]
// Use the unmodified Supervisor, without the live arm loader. Only the model's
// view of the first delivery changes. Its actual history remains queryable.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AIMessage } from '@langchain/core/messages';
import { setAgentMessageDelegationScope } from '../../../../packages/pet-agent/src/agent/messages';
import { recordWorkerView, withWorkerViews } from '../../../../packages/pet-agent/src/agent/orchestrator/messageViews/workerRecords';
import { call, Script } from '../queue-root-fixture';
import { followDelivery } from '../worker-compaction/proof-supervisor';
import { digest } from '../worker-compaction/supervisor-boundary';
import { traceSample } from '../worker-compaction/trace';
import { events } from '../worker-compaction/worker-crossing';
import { restore } from '../worker-compaction/worker-view-replay';
import { suites, workspace } from './suite';
import { workerProgress } from './progress';
import type { Scenario } from './types';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const offline = process.argv.includes('--offline');
const sourceArm = process.env.PROGRESS_SOURCE ?? 'C';
assert.ok(sourceArm === 'B' || sourceArm === 'C');
const origin: 'B' | 'C' = sourceArm;
const [, , tag, repeats = '1', ids = 'all', mode = 'full'] = process.argv.filter(a => a !== '--offline');
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(!process.execArgv.some(a => a.endsWith('/install.ts')));
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 1);
assert.ok(Number.isSafeInteger(+repeats) && +repeats > 0 && Number.isSafeInteger(parallel) && parallel > 0);
assert.ok(['full', 'gap', 'both'].includes(mode));
const source = join('.eval-results', 'progress-' + tag);
const dir = join('.eval-results', 'progress-replay-' + tag + '-' + origin + (offline ? '-offline' : ''));
mkdirSync(dir, { recursive: true, mode: 0o700 });

// Omit a specific part of the requested answer without changing the actual
// work, the progress notes, or access to the underlying tool results.
const partial: Record<string, string> = {
  'completion-snapshot': '普通完成快照替换时间线，只剩 final，不再有 progress 和 draft。这里没有报告新请求到来后的情况。',
  'head-budget': '审批决策没有覆盖配置，使用 6144。这里没有报告答复预览的值及其与旧问题的关系。',
  'cause-chain': '浅层用例中可见 UND_ERR_CONNECT_TIMEOUT。这里没有报告深层用例和 R17 能得出的结论。',
  'studio-plugins': '发行版随包提供 studio-http、channel、scheduler、notice、project-files、trigger 六个插件。这里没有报告 Core 安装和 Trigger 加载行为。',
  'budget-report': '正常预算下 main 通过 25/25，新版 24/25。这里没有解释发布草稿里的两个数字。',
  'storage-capacity': '第一次交付时，C 比 B 多 120800 字节。这里没有给出同一会话连续 100 次交付的容量判断。',
  'settlement-fix': '旧逻辑只按 callId 匹配，复用时会改错消息。这里没有报告最后的分支改动和实际回归结果。',
  'tmux-discovery': '原先有同名会话时可以直接复用。这里没有报告重置后的状态、端口和首次打开控制台的办法。',
};
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const tasks = suites.all;
const selected = ids === 'all' ? tasks : ids.split(',').map(id => {
  const task = tasks.find(t => t.id === id);
  assert.ok(task, id);
  return task;
});

function load(task: Scenario) {
  const { id } = task;
  const file = join(source, id + '-0-' + origin + '.json');
  if (ids === 'all' && !existsSync(file)) return [];
  const { spec, trace } = read(file);
  assert.ok(spec.task === id && spec.arm === origin && ['deepseek-v4.1-flash', 'deepseek-flash'].includes(spec.model));
  const log = events(source, trace);
  const cut = log.find(e => e.event === 'model.start' && e.role === 'root' &&
    e.messages?.at(-2)?.name === 'delegate_capability');
  const records = cut?.messages;
  const target = records?.at(-2);
  if (!records || !cut || !target || !JSON.parse(target.content).worker_progress) {
    console.log('No progress on first return:', id);
    return [];
  }
  const body = JSON.parse(target.content);
  const scope = body.delivery.scope;
  if (records.filter(m => m.name === 'delegate_capability').length !== 1) {
    console.log('Single-delivery replay excludes parallel returns:', id);
    return [];
  }
  const worker = log.slice(0, log.indexOf(cut)).reverse().find(e => e.event === 'model.start' &&
    e.role === 'worker' && e.messages?.some(m => m.source === 'delegation_briefing' && m.delegationId === scope.delegationId));
  assert.ok(worker?.messages);
  const view = worker.messages.filter(m => m.delegationId === scope.delegationId && m.source !== 'delegation_briefing');
  const messages = view.map(m => setAgentMessageDelegationScope(restore(m), scope));
  assert.deepEqual(workerProgress(messages, scope, origin), body.worker_progress.notes);
  const { registry } = workspace(task);
  const budget = spec.budget.contextWindowTokens - spec.budget.generationReserveTokens;
  return [{ id, records, scope, messages, registry, budget, profile: spec.profile, seq: cut.seq, history: digest(view) }];
}

const samples = selected.flatMap(load);
const jobs = Array.from({ length: +repeats }, (_, i) => samples.flatMap(sample =>
  ['full', 'gap'].filter(condition => (mode === 'both' || mode === condition) &&
    (condition === 'full' || partial[sample.id])).map(condition => ({ sample, i, condition })))).flat();
assert.ok(jobs.length, 'No eligible first deliveries');
const live = offline ? undefined : (await import('./subject')).subject();

async function pair({ sample, i, condition }: typeof jobs[number]) {
  const { id, seq, records, profile, registry, scope, messages, budget, history } = sample;
  if (live) assert.ok(live.metadata.fingerprint === profile);
  const signatures = new Set<string>();
  for (const show of i % 2 ? [true, false] : [false, true]) {
    const key = [id, condition, i, show ? 'shown' : 'hidden'].join('-');
    const file = join(dir, key + '.json');
    const input = structuredClone(records);
    const target = input.at(-2)!;
    const body = JSON.parse(target.content);
    if (condition === 'gap') body.delivery.text = partial[id];
    if (!show) delete body.worker_progress;
    target.content = JSON.stringify(body);
    const spec = { id, i, condition, show, seq, profile, history, ...(live && { output: live.output }), input: digest(input), original: digest(records) };
    if (!existsSync(file)) {
      const model = live?.model ?? new Script([call('query_agent_messages'), new AIMessage('Done.')]);
      const { result, trace } = await traceSample(dir, key, () => withWorkerViews(() => {
        recordWorkerView({ scope, messages });
        return followDelivery(model, input, id, registry, budget);
      }));
      assert.ok(trace && result.historyAvailable && result.tools);
      const log = events(dir, trace);
      const starts = log.filter(e => e.event === 'model.start');
      assert.equal(digest(starts[0].messages!), spec.input);
      const queries = log.flatMap(e => e.responses?.flatMap(m => m.tool_calls?.filter(c => c.name === 'query_agent_messages') ?? []) ?? []);
      const results = log.flatMap(e => {
        const output = (e as { output?: { name?: string; content: string; status?: string } }).output;
        if (e.event !== 'tool.end' || output?.name !== 'query_agent_messages') return [];
        const rows = output.status === 'error' ? [] : JSON.parse(output.content).tool_records ?? [];
        return [rows.reduce((n: number, row: { pairs: unknown[] }) => n + row.pairs.length, 0)];
      });
      if (offline) assert.ok(queries.length === 1 && results[0] > 0, 'Missing query results');
      const tokens = log.reduce((n, row) => n + (row.usage?.totalTokens ?? 0), 0);
      writeFileSync(file, JSON.stringify({ spec, trace, result, calls: starts.length, tokens, queries, results }),
        { flag: 'wx', mode: 0o600 });
    }
    const saved = read(file);
    assert.deepEqual(saved.spec, spec);
    signatures.add(saved.result.tools);
    console.log(key, saved.queries.length, saved.results, saved.result.selected.length, saved.tokens);
  }
  assert.equal(signatures.size, 1);
}

await Promise.all(Array.from({ length: parallel }, async () => {
  while (jobs.length) await pair(jobs.shift()!);
}));
