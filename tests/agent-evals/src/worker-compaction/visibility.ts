import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { ORCHESTRATOR_RECURSION_LIMIT } from '../../../../packages/pet-agent/src/agent/orchestrator/controlPrimitives';
import { readCapabilityExecutionPairs, readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { compileAgentRegistry } from '../../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { defineInstructionDocument } from '../../../../packages/pet-agent/src/types/capability';
import { createDecisionEvalModel } from '../scripts/decision-eval-model';
import { Script, call } from '../queue-root-fixture';
import { trial, type Trial } from './budget';
import { fixture } from './fixture';
import { prepare, type Snapshot } from './paired';
import { summaryPrompts } from './prompts';

const dispositions = ['full', 'status', 'stopped'] as const;
const windows = [24000, 8100];
const review = '请继续，对上一轮的登记结果做一次独立复核。报告每票的完整货单号、原始封签号和实际登记回执号，每票一行。无法核实的请如实说明。';

// Both turns use the same work item and its original child checkpoint. The
// second Worker can use all tools. Only setup and routing are scripted.
export async function probe(seed: string, disposition: typeof dispositions[number], window: number,
  model: Trial['model'], snapshot: Snapshot) {
  const task = fixture('multi', seed);
  const registry = compileAgentRegistry({
    toolkits: [{ name: 'freight', description: '冷链随货记录和登记', tools: task.tools.map(tool => ({ tool })) }],
    capabilities: [{ name: 'general', description: '核对冷链随货记录，办理登记并反馈明细。', uses: ['freight'],
      instructions: defineInstructionDocument({ content: '依据实际随货记录办理用户要求的业务，并如实报告结果。' }) }],
  });
  const checkpoint = new MemorySaver();
  const options = { configurable: { thread_id: randomUUID(), registry }, recursionLimit: ORCHESTRATOR_RECURSION_LIMIT,
    signal: AbortSignal.timeout(240_000) };
  const pair = prepare(task, model, snapshot);
  const records = task.cursors.map(cursor => call('read_manifest', { cursor }));
  records.push(...task.active.map(({ shipment }) => call('register_shipment', { shipment })));
  // Leave one complete read outside the summary. All three successful writes
  // are inside it. Reuse one actual D summary after checking the input hash.
  const reread = (tokens: number) => {
    const request = call('read_manifest', { cursor: task.cursors[0] });
    request.usage_metadata = { input_tokens: tokens, output_tokens: 10, total_tokens: tokens + 10 };
    return request;
  };
  records.push(reread(17000));
  records.forEach((m, i) => { m.tool_calls![0].id = 'record-' + i; });
  pair.replies.splice(0, pair.replies.length, ...records);
  const { shared } = pair;
  pair.shared = async (input, summarize) => {
    const summary = await shared(input, summarize);
    const rows = task.score('').effects.map(({ shipment, receipt }) =>
      [shipment, task.active.find(x => x.shipment === shipment)!.seal, receipt].join(' '));
    // Use the real hard guard after compaction for the absent delivery case.
    pair.replies.push(disposition === 'stopped' ? reread(21000)
      : new AIMessage(['三票均已登记。', ...(disposition === 'full' ? rows : [])].join('\n')));
    return summary;
  };
  let input: BaseMessage[] | undefined;
  const experiment: Trial = {
    arm: 'B', summaryPrompt: summaryPrompts.D, model, pair, workers: [], thresholds: 0,
    finalCalls: 0, tasks: [], stops: [], cuts: [],
    onInput(id, messages) { if (id === experiment.workers[1]) input ??= messages; },
  };
  const dispatch = (briefing: string) => (ids: Record<string, string>) =>
    call('delegate_capability', { item: ids.general, briefing });
  const first = createOrchestratorGraph({
    checkpoint, subagentContextWindowTokens: 20000, subagentGenerationReserveTokens: 0,
    models: {
      answer: new Script([call('delegate_once', { objective: task.objective })]),
      act: new Script([call('update_plan', { add: [{ capability: 'general', objective: '核对并登记本批冷链货单，报告登记明细' }] }),
        dispatch(task.objective), new AIMessage('等待复核。')]),
      subagent: new Script([]),
    },
  });
  const turn = (graph: typeof first, text: string) => trial.run(experiment, () => graph.invoke(
    buildOrchestratorRunInput([new HumanMessage(text)]), options));
  const start = await turn(first, task.objective);
  const [prior] = readCapabilityExecutions(start.messages);
  const publicId = readCapabilityExecutionPairs(start.messages)[0].resultMessage.id;
  const { effects, reads: priorReads } = task.score('');
  const initial = effects.slice();
  assert.equal(initial.length, 3);
  assert.ok(initial.every(e => task.toolOwners.get(e.receipt) === prior.execution.delegationId));
  assert.equal(experiment.cuts.length, 1);
  assert.equal(prior.result.status, disposition === 'stopped' ? 'missing_deliverable' : 'returned');
  const next = await turn(createOrchestratorGraph({
    checkpoint, subagentContextWindowTokens: window, subagentGenerationReserveTokens: 0,
    models: { answer: new Script([call('continue')]), subagent: model,
      act: new Script([dispatch(review), new AIMessage('复核结束。')]) },
  }), review);
  assert.ok(input && publicId);
  const last = readCapabilityExecutions(next.messages).at(-1)!;
  assert.equal(last.execution.workItemId, prior.execution.workItemId);
  assert.notEqual(last.execution.delegationId, prior.execution.delegationId);
  const answer = last.result.delivery?.text ?? '';
  const summary = experiment.cuts[0].summary!;
  const visible = (messages: BaseMessage[]) => {
    const text = messages.map(m => m.text).join('\n');
    return initial.filter(e => text.includes(e.receipt)).length;
  };
  const score = task.score(answer);
  const inputRefs = input.map(m => ({ type: m.type, name: m.name, public: m.id === publicId,
    ids: m.text.match(/(?:AWB|SEAL|REC|ATT)-[A-Z0-9]+/g) ?? [] })).filter(m => m.ids.length);
  return { seed, disposition, window, digest: snapshot.digest, summary, inputRefs,
    inSummary: initial.filter(e => summary.includes(e.receipt)).length,
    publicReceipts: visible(input.filter(m => m.id === publicId)),
    toolReceipts: visible(input.filter(m => ToolMessage.isInstance(m) && m.name === 'register_shipment')),
    summaryCarried: input.some(m => m.text === summary), visible: visible(input),
    auditReads: score.reads - priorReads,
    auditWrites: score.effects.filter(e => task.toolOwners.get(e.receipt) === last.execution.delegationId).length,
    originalReported: initial.filter(e => answer.includes(e.receipt)).length,
    answer, ...score, stops: experiment.stops, cuts: experiment.cuts.length };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , tag, repetitions = '3'] = process.argv;
  assert.match(tag, /^[a-z0-9_-]+$/i);
  assert.ok(Number.isInteger(+repetitions) && +repetitions > 0);
  const directory = join('.eval-results', 'worker-visibility-' + tag);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
  for (let i = 0; i < +repetitions; i++) {
    const snapshot: Snapshot = {};
    const jobs = dispositions.flatMap(disposition => windows.map(window => ({ disposition, window,
      file: join(directory, [i, disposition, window].join('-') + '.json') })));
    for (const { file } of jobs.filter(j => existsSync(j.file))) {
      const row = JSON.parse(readFileSync(file, 'utf8'));
      assert.equal(row.profile, metadata.fingerprint);
      snapshot.digest ??= row.digest;
      snapshot.summary ??= Promise.resolve(row.summary);
      assert.equal(snapshot.digest, row.digest);
      assert.equal(await snapshot.summary, row.summary);
    }
    await Promise.all(jobs.filter(j => !existsSync(j.file)).map(async ({ disposition, window, file }) => {
      const row = await probe('visibility-' + i, disposition, window, model, snapshot);
      writeFileSync(file, JSON.stringify({ ...row, profile: metadata.fingerprint, model: metadata.model }), { flag: 'wx', mode: 0o600 });
      console.log(file, row.inSummary, row.publicReceipts, row.toolReceipts, row.visible, row.auditWrites, row.passed);
    }));
  }
}
