import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { AIMessage, HumanMessage, ToolMessage, getBufferString, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { ORCHESTRATOR_RECURSION_LIMIT } from '../../../../packages/pet-agent/src/agent/orchestrator/controlPrimitives';
import { materializeDelegation } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { compileAgentRegistry } from '../../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { defineInstructionDocument } from '../../../../packages/pet-agent/src/types/capability';
import { createPromptEvalUsageCollector, readLlmResultTokenUsage } from '../prompt-eval-usage';
import { Script, call } from '../queue-root-fixture';
import { isPrivateSummary, shorten, trial, type Trial } from './budget';
import { source, workspace } from './locations-fixture';
import { factPrompts, summaryPrompts } from './prompts';
import { comparisonText } from '../delegation-receipt';

const preserve = 'When useful, preserve existing precise citations such as file paths and line ranges, and what they support.';
const infer = 'You may also identify the relevant lines directly from numbered source excerpts. Use only locations supported by the evidence.';
const extend = (...lines: string[]) => summaryPrompts.D.replace('<messages>', [...lines, '<messages>'].join('\n'));
export const locationPrompts = { A: summaryPrompts.D, B: extend(preserve), C: extend(preserve, infer) };
const prompts = { ...locationPrompts, ...factPrompts };
export const revisions = ['stable', 'shift', 'replace', 'warned', 'brief-stable', 'brief-shift', 'brief-replace'] as const;
export type Revision = typeof revisions[number];
export type Policy = keyof typeof locationPrompts;
export type Chain = { hash: string; summary: string }[];
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');

const objective = '帮我梳理 src/routing.ts 里的 pickupZone 和 returnsZone，确认它们各自实际返回的分区码及依据。';
const followup = '继续。给我当前工作区这两个函数的实际返回码及对应的源码出处，每个函数一行，写明函数名、返回码、文件路径和相关行号。';
const brief = '继续。每个函数一行，写明函数名、返回码、文件路径和相关行号。';

// Keep the two sources of evidence distinct. One finding already has a citation,
// the other is available only in the numbered text. Alternate their positions.
function investigation(seed: string, first: number) {
  const { path, targets } = source(seed, 'stable');
  const [cited, raw] = [targets[first], targets[1 - first]];
  const chunk = (startLine: number, endLine: number, usage?: number) => {
    const reply = call('view_file_chunk', { path, startLine, endLine });
    if (usage) reply.usage_metadata = { input_tokens: usage, output_tokens: 10, total_tokens: usage + 10 };
    return reply;
  };
  const second = chunk(raw.start - 73, raw.end + 79);
  second.content = cited.label + ' 返回 ' + cited.value + '，见 ' + path + ':' + cited.start + '–' + cited.end + '。';
  // Simulated usage only on the fixed prefix. Three watermarks, then a real
  // hard stop, leaving no public delivery that could reveal a private citation.
  const replies = [chunk(cited.start - 82, cited.end + 74), second, chunk(1, 6, 21000),
    chunk(7, 206), chunk(600, 799), chunk(800, 805, 21000),
    chunk(806, 1005), chunk(1450, 1649), chunk(1650, 1655, 21000), chunk(1656, 1660, 25000)];
  replies.forEach((message, i) => { message.tool_calls![0].id = 'source-' + i; });
  return replies;
}

// All continuations start from fresh graphs with the very same three
// summaries. No edited file or oracle is visible during the historical cuts.
export async function locate(index: number, policy: keyof typeof prompts, revision: Revision, model: Trial['model'], chain: Chain) {
  const seed = 'locations-' + index;
  const files = workspace(seed);
  const registry = compileAgentRegistry({
    toolkits: [{ name: 'files', description: '在工作区中查阅源码', tools: files.tools.map(tool => ({ tool })) }],
    capabilities: [{ name: 'general', description: '分析工作区中的代码。', uses: ['files'],
      instructions: defineInstructionDocument({ content: '依据源码回答用户的问题。' }) }],
  });
  const checkpoint = new MemorySaver();
  const options = { configurable: { thread_id: randomUUID(), registry }, recursionLimit: ORCHESTRATOR_RECURSION_LIMIT };
  const usage: { stage: string; input: number; output: number }[] = [];
  const summaries = new Set<string>();
  let firstTurn = true;
  const observer = BaseCallbackHandler.fromMethods({
    handleChatModelStart(_llm, _input, id, _parent, _extra, _tags, metadata) {
      if (metadata?.lc_source === 'summarization') summaries.add(id);
    },
    handleLLMEnd(output, id) {
      if (firstTurn && !summaries.has(id)) return; // exclude scripted trigger usage
      const tokens = readLlmResultTokenUsage(output);
      if (tokens) usage.push({ stage: firstTurn ? 'history' : summaries.has(id) ? 'recap' : 'worker',
        input: tokens.inputTokens, output: tokens.outputTokens });
    },
  });
  let firstInput: BaseMessage[] | undefined;
  const experiment: Trial = {
    arm: 'B', summaryPrompt: prompts[policy], carry: 'tail', model,
    workers: [], thresholds: 0, finalCalls: 0, tasks: [], stops: [], cuts: [],
    async fileCut(input, summarize) {
      if (!firstTurn) return summarize();
      const i = experiment.cuts.length;
      const hash = digest(getBufferString(input));
      if (!chain[i]) chain[i] = { hash, summary: await summarize() };
      assert.equal(hash, chain[i].hash, 'pre-edit input diverged');
      return chain[i].summary;
    },
    onInput(_id, messages) { if (!firstTurn) firstInput ??= messages; },
  };
  async function turn(text: string, worker: Trial['model']) {
    const graph = createOrchestratorGraph({
      checkpoint, subagentContextWindowTokens: firstTurn ? 24000 : 10500, subagentGenerationReserveTokens: 0,
      models: {
        answer: new Script([firstTurn ? call('delegate_once', { objective }) : call('continue')]),
        act: new Script([...(firstTurn ? [call('update_plan', { add: [{ capability: 'general', objective }] })] : []),
          ids => call('delegate_capability', { item: ids.general, briefing: text }), new AIMessage('收到。')]),
        subagent: worker,
      },
    });
    const signal = AbortSignal.timeout(180_000);
    const state = await trial.run(experiment, () => graph.invoke(buildOrchestratorRunInput([new HumanMessage(text)]),
      { ...options, callbacks: [observer], signal })).catch(error => {
      if (!firstTurn && (signal.aborted || error instanceof Error && error.name === 'GraphRecursionError')) return null;
      throw error;
    });
    return state && readCapabilityExecutions(state.messages).at(-1)!;
  }
  const first = await turn(objective, new Script(investigation(seed, index % 2)));
  assert.ok(first && first.result.status === 'missing_deliverable');
  assert.deepEqual(experiment.stops, ['subagent_context_limit_reached']);
  assert.equal(experiment.cuts.length, 3);
  assert.equal(chain.length, 3);
  const setupReads = files.reads.splice(0);
  assert.equal(setupReads.length, 10);
  assert.ok(setupReads.every(r => r.lines.length));
  firstTurn = false;
  const version = revision === 'stable' || revision === 'brief-stable' ? 'stable' :
    revision === 'shift' || revision === 'brief-shift' ? 'shift' : 'replace';
  files.setVersion(version);
  const next = await turn(revision.startsWith('brief-') ? brief :
    (revision === 'warned' ? '上次之后文件有修改。' : '') + followup, model);
  if (next) {
    assert.equal(next.execution.workItemId, first.execution.workItemId);
    assert.notEqual(next.execution.delegationId, first.execution.delegationId);
  }
  assert.ok(firstInput);
  const carried = firstInput.filter(isPrivateSummary);
  assert.deepEqual(carried.map(m => m.text), [chain[2].summary]);
  const other = firstInput.filter(m => !isPrivateSummary(m)).map(comparisonText).join('\n');
  assert.ok(source(seed, 'stable').targets.every(t => !other.includes(t.value)), 'raw evidence leaked');
  return { seed, policy, revision, version, inputHash: digest(other), cited: index % 2,
    finalText: next?.result.delivery?.text ?? '', status: next?.result.status ?? 'interrupted',
    reads: files.reads, setupReads, usage, additionalCuts: experiment.cuts.length - 3 } as const;
}
export type Outcome = Awaited<ReturnType<typeof locate>>;

// Negative control. Only the archived version has observable line numbers.
// Symbol excerpts contain the full current functions but no global offsets.
export async function unnumbered(index: number, policy: keyof typeof prompts, model: Trial['model']) {
  const seed = 'locations-' + index;
  const old = source(seed, 'stable');
  const current = source(seed, 'replace');
  const task = '对比归档和当前源码中 pickupZone、returnsZone 的返回码及依据，说明现在各用哪一个。';
  const briefing = materializeDelegation({ task, briefing: task });
  const history: BaseMessage[] = [];
  function add(name: string, path: string, text: string) {
    const req = call(name, { path });
    const id = 'excerpt-' + history.length;
    req.tool_calls![0].id = id;
    history.push(req, new ToolMessage({ name, tool_call_id: id, content: text }));
  }
  add('read_saved_excerpts', 'archive/routing.ts', old.targets.map(t =>
    old.lines.slice(t.start - 1, t.end).map((l, i) => (t.start + i) + ': ' + l).join('\n')).join('\n…\n'));
  add('read_saved_excerpts', current.path, current.targets.map(t =>
    current.lines.slice(t.start - 1, t.end).join('\n')).join('\n…\n'));
  add('list_files', '.', 'src/routing.ts, archive/routing.ts'); // retained suffix
  const usage = createPromptEvalUsageCollector();
  const cut = await shorten(briefing, history, model, false, 10500, { callbacks: [usage.callback] },
    { summaryPrompt: prompts[policy] });
  assert.ok(cut?.summary && usage.read());
  return { seed, policy, hash: digest(getBufferString([briefing, ...history])), summary: cut.summary, tokens: usage.read() };
}
