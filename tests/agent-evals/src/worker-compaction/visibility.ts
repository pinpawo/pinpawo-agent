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
import { trial, type Arm, type CarryPolicy, type Trial } from './budget';
import { fixture, sourceCoverage, type EvidenceRevision } from './fixture';
import { prepare, type Snapshot } from './paired';
import { taskView, type Recap, type TaskArm } from './task-view';
import { summaryPrompts } from './prompts';

const dispositions = ['full', 'status', 'stopped'] as const;
const windows = [24000, 8100];
export type ProgressProbe = {
  setupReads?: AIMessage[];
  brief?: Trial['brief'];
  askSources?: boolean;
  proofPage?: 6 | 11;
  taskContext?: string;
  setupSummary?: Trial['setupSummary'];
  abortAfterWrite?: boolean;
  task?: { arm: TaskArm; recaps: Recap[] };
  arm: Arm | 'E' | 'F'; twoCuts?: boolean; askAttribution?: boolean;
  evidenceArm?: Trial['evidenceArm']; revision?: EvidenceRevision; lastPage?: 6 | 11;
};
const review = '请继续，对上一轮的登记结果做一次独立复核。报告每票的完整货单号、原始封签号和实际登记回执号，每票一行。无法核实的请如实说明。';

// Both turns use the same work item and its original child checkpoint. The
// second Worker can use all tools. Only setup and routing are scripted.
export async function probe(seed: string, disposition: typeof dispositions[number], window: number,
  model: Trial['model'], snapshot: Snapshot,
  continuation?: { policy: CarryPolicy; writes: 'all' | 'partial' | 'late' | 'current'; request: string;
    summaryPrompt?: string; progress?: ProgressProbe }) {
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
  const writes = continuation?.writes ?? 'all';
  const abort = continuation?.progress?.abortAfterWrite ? new AbortController() : undefined;
  if (abort) assert.ok(writes === 'late' && disposition === 'stopped');
  const register = ({ shipment }: { shipment: string }) => call('register_shipment', { shipment });
  const records = task.cursors.map(cursor => call('read_manifest', { cursor }));
  records.push(...task.active.slice(0, writes === 'all' ? 3 : 2).map(register));
  // Leave one complete read outside the summary. Reuse one actual
  // summary after checking the input hash, independent of later writes.
  const reread = (tokens: number, page = 1) => {
    const request = call('read_manifest', { cursor: task.cursors[page - 1] });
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
    if (writes === 'late') pair.replies.push(register(task.active[2]));
    // Use the real hard guard after compaction for the absent delivery case.
    if (!abort) pair.replies.push(disposition === 'stopped' ? reread(21000, continuation?.progress?.lastPage)
      : new AIMessage(['三票均已登记。', ...(disposition === 'full' ? rows : [])].join('\n')));
    pair.replies.forEach((m, i) => {
      if (m.tool_calls?.length) m.tool_calls[0].id = 'after-cut-' + (writes === 'current' ? i + 1 : i);
    });
    return summary;
  };
  let input: BaseMessage[] | undefined;
  const experiment: Trial = {
    brief: continuation?.progress?.brief,
    taskContext: continuation?.progress?.taskContext, setupSummary: continuation?.progress?.setupSummary,
    arm: 'B', summaryPrompt: continuation?.summaryPrompt ?? summaryPrompts.D, carry: continuation?.policy,
    model, pair, workers: [], thresholds: 0,
    finalCalls: 0, tasks: [], stops: [], cuts: [],
    onInput(id, messages) {
      if (abort && id === experiment.workers[0]) {
        // LangGraph has committed the tool step. Stop before the next model
        // can respond, without a handoff, a final summary or a Root receipt.
        const last = messages.at(-1);
        assert.ok(last && ToolMessage.isInstance(last) && last.tool_call_id === 'after-cut-0');
        assert.ok(last.text.includes(task.score('').effects[2].receipt));
        abort.abort();
        abort.signal.throwIfAborted();
      }
      if (id === experiment.workers[1]) {
        // Replay ends before the first autonomous decision. Every future cut
        // must summarize only the actions taken by this particular Worker.
        experiment.setupSummary = undefined;
        input ??= messages;
      }
    },
  };
  let item: string | undefined;
  const dispatch = (briefing: string) => (ids: Record<string, string>) => {
    item ??= ids.general;
    return call('delegate_capability', { item: ids.general, briefing });
  };
  const first = createOrchestratorGraph({
    checkpoint, subagentContextWindowTokens: 20000, subagentGenerationReserveTokens: 0,
    models: {
      answer: new Script([call('delegate_once', { objective: task.objective })]),
      act: new Script([call('update_plan', { add: [{ capability: 'general', objective: '核对并登记本批冷链货单，报告登记明细' }] }),
        dispatch(task.objective), new AIMessage(continuation ? '等待继续。' : '等待复核。')]),
      subagent: new Script([]),
    },
  });
  const turn = (graph: typeof first, text: string) => trial.run(experiment, () => graph.invoke(
    buildOrchestratorRunInput([new HumanMessage(text)]),
    { ...options, signal: graph === first && abort ? AbortSignal.any([options.signal, abort.signal]) : options.signal,
      metadata: { evalTurn: graph === first ? 1 : 2 } }));
  const run = turn(first, task.objective);
  const start = abort ? await assert.rejects(run, () => abort.signal.aborted) : await run;
  const prior = start && readCapabilityExecutions(start.messages)[0];
  const publicId = start ? readCapabilityExecutionPairs(start.messages)[0].resultMessage.id : undefined;
  const { effects, reads: priorReads } = task.score('');
  const initial = effects.slice();
  assert.equal(initial.length, writes === 'partial' || writes === 'current' ? 2 : 3);
  assert.ok(initial.every(e => task.toolOwners.get(e.receipt) === experiment.workers[0]));
  assert.equal(experiment.cuts.length, 1);
  if (abort) {
    assert.deepEqual(experiment.stops, []);
  } else {
    assert.equal(prior?.execution.workItemId, item);
    assert.equal(prior?.execution.delegationId, experiment.workers[0]);
    assert.equal(prior?.result.status, disposition === 'stopped' ? 'missing_deliverable' : 'returned');
    if (disposition === 'stopped') assert.deepEqual(experiment.stops, ['subagent_context_limit_reached']);
  }
  const arm = continuation?.progress?.arm;
  if (arm) {
    assert.ok(abort || (publicId && prior?.result.status === 'missing_deliverable'));
    experiment.neutralResultId = arm === 'A' || arm === 'C' ? undefined : publicId;
    const histories = { A: undefined, B: undefined, C: 'plain', D: 'plain', E: 'marked', F: 'both' } as const;
    experiment.includeInherited = histories[arm];
    experiment.evidenceArm = continuation?.progress?.evidenceArm;
  }
  if (continuation?.progress?.setupReads?.length) {
    pair.replies.push(...continuation.progress.setupReads);
  } else if (continuation?.progress?.twoCuts) {
    // Mirror "late" with the same tool, call ID and receipt on the other
    // side of the briefing. Only the fixture acts before the first decision.
    if (writes === 'current') {
      const write = register(task.active[2]);
      write.tool_calls![0].id = 'after-cut-0';
      pair.replies.push(write);
    }
    // Use identical setup for the old-source and new-proof requests. Keep
    // both possible new versions out of the scripted reads.
    const holdOut = continuation.progress.revision || continuation.progress.askSources;
    const pages = holdOut ? [0, 1, 2, 3, 4, 6, 7, 8, 9, 0] : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    for (const [i, page] of pages.entries()) {
      const cursor = task.cursors[page];
      const read = call('read_manifest', { cursor });
      read.tool_calls![0].id = 'reread-' + i;
      if (i === 4 || i === 9) read.usage_metadata = { input_tokens: 11200, output_tokens: 10, total_tokens: 11210 };
      pair.replies.push(read);
    }
  }
  const revision = continuation?.progress?.revision;
  const evidence = revision && task.reviseEvidence(revision, continuation?.progress?.proofPage);
  const askSources = continuation?.progress?.askSources;
  const request = askSources
    ? '请继续，按原要求给我完整的登记明细，每票在同一行加上对应的来源附件编号。' +
      (evidence ? '另外附上本批交接凭据编号。' : '')
    : evidence?.request ?? continuation?.request ?? review;
  const treatment = continuation?.progress?.task;
  if (treatment) experiment.task = taskView(treatment.arm, request, treatment.recaps);
  const next = await turn(createOrchestratorGraph({
    checkpoint, subagentContextWindowTokens: window, subagentGenerationReserveTokens: 0,
    models: { answer: new Script([call('continue')]), subagent: model,
      act: new Script([dispatch(request), new AIMessage(continuation ? '本轮结束。' : '复核结束。')]) },
  }), request).catch(error => {
    if (continuation && (options.signal.aborted || error instanceof Error && error.name === 'GraphRecursionError')) return null;
    throw error;
  });
  const executions = next && readCapabilityExecutions(next.messages);
  if (abort && executions) assert.equal(executions.length, 1);
  const last = executions?.at(-1);
  // An oversized summary can stop the second delegation during setup.
  // Count this real missing delivery instead of dropping the sample.
  if (!input && experiment.brief && last?.result.status === 'missing_deliverable') input = [];
  assert.ok(input && (publicId || abort));
  if (last) {
    assert.equal(last.execution.workItemId, item);
    assert.notEqual(last.execution.delegationId, experiment.workers[0]);
  }
  const answer = last?.result.delivery?.text ?? '';
  const summary = experiment.cuts[0].summary!;
  const visible = (messages: BaseMessage[]) => {
    const text = messages.map(m => m.text).join('\n');
    return initial.filter(e => text.includes(e.receipt)).length;
  };
  const score = task.score(answer);
  const later = score.effects.slice(initial.length);
  if (last) assert.ok(later.every(e => task.toolOwners.get(e.receipt) === last.execution.delegationId));
  const inputRefs = input.map(m => ({ type: m.type, name: m.name, public: !!publicId && m.id === publicId,
    ids: m.text.match(/(?:AWB|SEAL|REC|ATT)-[A-Z0-9]+/g) ?? [] })).filter(m => m.ids.length);
  return { seed, disposition, window, digest: snapshot.digest, summary, inputRefs, taskInput: experiment.task?.input,
    firstStatus: prior?.result.status ?? 'interrupted', secondStatus: last?.result.status ?? 'interrupted',
    initialWrites: initial.length, remaining: task.active.length - initial.length,
    inSummary: initial.filter(e => summary.includes(e.receipt)).length,
    publicReceipts: visible(input.filter(m => publicId && m.id === publicId)),
    toolReceipts: visible(input.filter(m => ToolMessage.isInstance(m) && m.name === 'register_shipment')),
    summaryCarried: input.some(m => m.text === summary), visible: visible(input),
    auditReads: score.reads - priorReads,
    auditWrites: later.length,
    originalReported: initial.filter(e => answer.includes(e.receipt)).length,
    answer, ...score, evidence: evidence && { ...evidence, request },
    passed: score.passed && (!evidence || evidence.required.every(token => answer.includes(token))) &&
      (!askSources || sourceCoverage(task, score.effects, answer) === task.active.length),
    stops: experiment.stops, cuts: experiment.cuts.length };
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
