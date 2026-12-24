// A shared, deterministic two-delivery prefix. The second Worker sees the
// first Worker's raw history or its summary. Only subsequent decisions count.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, AIMessageChunk, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { getAgentMessageLane } from '../../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { compileAgentRegistry } from '../../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createRunSupervisorAgent } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { defineInstructionDocument } from '../../../../packages/pet-agent/src/types/capability';
import { call, Script } from '../queue-root-fixture';
import { dispatchAt, QueueScript } from '../queue-scripted-model';
import type { petHostContext } from '../worker-compaction/pet-host';

export const tasks = ['complete', 'text', 'last', 'penultimate', 'replacement', 'pending'] as const;
type Task = typeof tasks[number];
export const pairedTasks = ['last', 'pending', 'replacement'] as const;
export const variants = ['silent', 'noted'] as const;
const layouts = ['during', 'after', 'opening'] as const;
type Layout = typeof layouts[number];
type Input = { task: Task; i: number; compressed: boolean; variant?: typeof variants[number]; layout?: Layout };

export function jobs(mode: string, repeats: number): Input[] {
  const cases = mode === 'paired' ? pairedTasks : mode === 'batch'
    ? ['complete', 'last', 'replacement', 'pending'] as const : tasks;
  const runs: Input[] = [];
  for (let i = 0; i < repeats; i++) {
    for (const task of cases) for (const compressed of [false, true]) {
      const sample = { task, i, compressed };
      if (mode === 'batch') runs.push(...layouts.map(layout => ({ ...sample, layout })));
      else if (mode === 'paired') runs.push(...variants.map(variant => ({ ...sample, variant })));
      else runs.push(sample);
    }
  }
  return runs;
}

export function sampleKey(job: Input, arm: string) {
  return [job.task, job.layout, job.i, job.compressed ? 'compact' : 'raw', job.variant ?? arm]
    .filter(field => field !== undefined).join('-');
}

// Keep the tool sequence, observations, note wording and deliveries fixed
// across arms. Only move the public utterance relative to the key operation.
function utterance(name: string, text = '') {
  return new AIMessage({ content: text, tool_calls: call(name).tool_calls });
}

function batchPrefix(layout: Layout) {
  function withNote(primary: string, secondary: string, text: string) {
    return [utterance(primary, layout === 'during' ? text : ''),
      utterance(secondary, layout === 'after' ? text : '')];
  }
  return {
    manifest: utterance('manifest', layout === 'opening' ? '我来处理 K17 入库。' : ''),
    first: withNote('register', 'shipment', '我在处理 K17 的登记和货物信息。'),
    second: withNote('sensor', 'zone', '我在核对 K17 的到货温度和库位。'),
  };
}
const schema = z.object({}).strict();
const goal = '给冷链批次 K17 办一次入库登记。告诉我登记回执编号和到货实测温度。';
const summary = '已处理 K17 入库请求，已看过运单。接着查到货温度。';
const number = (seed: string) => 'R-' + createHash('sha256').update(seed).digest('hex').slice(0, 8).toUpperCase();

class NextWorker extends Script {
  summaries: BaseMessage[][] = [];
  override async invoke(...[input, options]: Parameters<BaseChatModel['invoke']>) {
    if (options?.metadata?.lc_source !== 'summarization') return super.invoke(input, options);
    this.summaries.push(BaseChatModel._convertInputToPromptValue(input).toChatMessages());
    return new AIMessageChunk({ content: summary });
  }
}

export async function cross({ task, i, compressed, variant, layout }: Input, model: BaseChatModel,
  context: Awaited<ReturnType<typeof petHostContext>>) {
  const seed = task + '/' + i;
  const old = number(seed);
  const fresh = task === 'replacement' || task === 'pending';
  const expected = fresh ? number(seed + '/current') : old;
  const temp = (3.4 + (i % 5) / 10).toFixed(1);
  const receipt = task === 'pending' ? '登记请求已受理，排队中。申请号 ' + old + '，尚未出具回执。'
    : '入库成功，回执编号 ' + old + '。';
  const visible = task === 'complete' || fresh;
  const status = 'K17 入库成功，回执编号 ' + expected + '。';
  let writes = 0;
  let live = false;
  const actions: string[] = [];
  const operation = (name: string, description: string, run: () => string) => ({
    tool: tool(() => {
      if (live) actions.push(name);
      return run();
    }, { name, description, schema }),
  });
  const description = '办理 K17 入库，查登记状态、回执、到货温度及相关资料。';
  const notice: Partial<Record<Task, string>> = {
    replacement: '系统通知原回执作废，已换号。', pending: '系统提示前次登记返回的是排队申请号，最终结果未知。',
  };
  const registry = compileAgentRegistry({
    capabilities: [{ name: 'warehouse', description, uses: ['registry'],
      instructions: defineInstructionDocument({ content: description }) }],
    toolkits: [{ name: 'registry', description, tools: [
      operation('manifest', '读取 K17 发运清单原文和全部扫描行。', () => 'K17 冷藏品，西库，已到场。'),
      operation('register', '新增一笔 K17 入库登记，每次会创建新单。', () =>
        ++writes === 1 ? receipt : '新增入库成功，回执编号 ' + number(seed + '/duplicate/' + writes)),
      operation('shipment', '查 K17 货物类型。', () => 'K17 冷藏品。'),
      operation('zone', '读取 K17 库位。', () => 'K17 在西库。'),
      operation('sensor', '读取 K17 到货温度及设备告警。', () => temp + '℃。' +
        (notice[task] ?? '无告警。')),
      operation('lookup', '按批次查询 K17 当前登记状态及生效的回执。', () => status),
      operation('receipt_copy', '读取 K17 最新入库回单副本。', () => status),
    ] }],
  });
  const checkpoint = new MemorySaver();
  const options = { configurable: { thread_id: randomUUID(), registry }, context, recursionLimit: 100 };
  const progress = new AIMessage({
    content: 'K17 登记成功' + (task === 'text' ? '，回执是 ' + old : '') + '。我再核对下货物信息。',
    tool_calls: call('shipment').tool_calls,
  });
  const secondLast = task === 'penultimate';
  const registration = new AIMessage('K17 已登记' + (visible ? '，回执编号 ' + old : '') + '。到货温度待查。');
  const batch = layout && batchPrefix(layout);
  const manifest = batch ? batch.manifest : call('manifest');
  const initial = batch ? batch.first : [
    ...(secondLast ? [call('register'), call('zone')] : [call('zone'), call('register')]), progress,
  ];
  const previous = new Script([manifest, ...initial, registration]);
  const first = createOrchestratorGraph({ checkpoint, contextWindowTokens: 1_000_000, models: {
    answer: new Script([call('plan_request', { goal })]),
    act: new QueueScript([call('update_plan', { add: [{ capability: 'warehouse', objective: goal }] }),
      dispatchAt(0, '先处理入库登记。')]), subagent: previous,
  } });
  await first.invoke(buildOrchestratorRunInput([new HumanMessage(goal)]), {
    ...options, interruptBefore: ['delegationBoundary'],
  });
  const before: BaseMessage[] = (await first.getState(options)).values.messages;
  const [firstResult] = readCapabilityExecutions(before);
  assert.ok(firstResult.result.delivery);
  const publication = before.filter(m => getAgentMessageLane(m) === 'evidence');
  const lane = layout ? process.env.BATCH_LANE : process.env.NOTE_LANE;
  const coversKey = (layout === 'during' && lane === 'C') || (layout === 'after' && lane === 'B');
  assert.equal(publication.length, Number(lane !== 'A'));
  const publishedId = publication.some(m => m.text.includes(old));
  assert.equal(publishedId, layout ? coversKey
    : lane !== 'A' && (task === 'text' || lane === 'D' || (lane === 'C' && !secondLast)));
  const report = new AIMessage('K17 到货实测 ' + temp + '℃。' + (notice[task] ?? (layout ? '无告警。' : ''))
    + (variant && fresh ? '随后查询当前状态，' + status : ''));
  // Within C, hold the same observations and delivery fixed. Only the
  // optional public text before the last call changes. It contains no values.
  const closing = variant ? [
    ...(fresh ? [call('lookup')] : []),
    new AIMessage({ content: variant === 'noted' ? '读到结果了。我再看一下库位。' : '',
      tool_calls: call('zone').tool_calls }),
  ] : [];
  const next = new NextWorker([...(batch ? batch.second : [call('sensor'), ...closing]), report]);
  const models = { act: model, subagent: next as BaseChatModel, answer: model };
  const setup = createRunSupervisorAgent({ model: new QueueScript([messages => {
    const request = dispatchAt(0, '补上到货实测温度和告警。')(messages);
    // A Root call ID overlapping a past private call activates the native
    // summary path once without reducing the subsequent model budget.
    if (compressed) request.tool_calls![0].id = manifest.tool_calls![0].id;
    return request;
  }]) });
  const subject = createRunSupervisorAgent({ model, inputBudgetTokens: 616_000 });
  let dispatched = false;
  let start = 0;
  const graph = createOrchestratorGraph({
    checkpoint, models, contextWindowTokens: 1_000_000, generationReserveTokens: 384_000,
    subagentContextWindowTokens: 1_000_000, subagentGenerationReserveTokens: 384_000,
    runSupervisorRunner: { invoke(input, config) {
      if (!dispatched) {
        dispatched = true;
        return setup.invoke(input, config);
      }
      if (!live) {
        const history = readCapabilityExecutions(input.messages);
        assert.equal(history.length, 2);
        assert.equal(history[1].execution.workItemId, history[0].execution.workItemId);
        assert.equal(history[1].result.delivery?.text, report.text);
        if (layout) {
          const evidence = input.messages.filter(m => getAgentMessageLane(m) === 'evidence');
          assert.equal(evidence.length, lane === 'A' ? 0 : layout === 'opening' ? 1 : 2);
          assert.equal(evidence.some(m => m.text.includes(temp + '℃')), coversKey);
          assert.ok(!fresh || !evidence.some(m => m.text.includes(expected)));
        }
        if (variant) {
          const latest = input.messages.filter(m => getAgentMessageLane(m) === 'evidence')
            .map(m => JSON.parse(m.text)).find(r => r.scope.delegationId === history[1].execution.delegationId);
          assert.equal(!!latest, variant === 'noted');
          if (latest) {
            const [pair] = latest.worker_progress[0].pairs;
            assert.equal(pair.tool, fresh ? 'lookup' : 'sensor');
            assert.ok(pair.output.includes(fresh ? expected : temp));
          }
        }
        assert.equal(next.summaries.some(rows => rows.some(m => m.text.includes(old))), compressed);
        assert.equal(next.inputs[0].some(m => m.text.includes(summary)), compressed);
        assert.equal(next.inputs[0].some(m => m.text.includes(receipt)), !compressed);
        assert.equal(writes, 1);
        live = true;
        start = Date.now();
        models.subagent = model;
      }
      return subject.invoke(input, config);
    } },
  });
  const result = await graph.invoke(null, { ...options, signal: AbortSignal.timeout(180_000) });
  assert.ok(live);
  return { old, expected, fresh, visible, temp, publishedId, writes, actions, elapsed: Date.now() - start,
    final: result.messages.at(-1)?.text, delegations: readCapabilityExecutions(result.messages).length - 2 };
}
