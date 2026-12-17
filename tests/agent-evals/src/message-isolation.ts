import { randomUUID } from 'node:crypto';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import type { BaseLanguageModelInput } from '@langchain/core/language_models/base';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { RunnableLambda } from '@langchain/core/runnables';
import { MemorySaver } from '@langchain/langgraph';
import { getAgentMessageRunId, makeToolProtocolSafe } from '../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutionPairs } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createRunSupervisorAgent } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent';
import { workItemId } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/controlContext';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { delegateOnceInput } from './delegate-once-fixture';
import { buildFailedRouteHistory, isolateFailedRoutes } from './message-isolation-history';
import { createInspectionRegistry, projectWorkerHistory } from './message-isolation-worker';
import { createStudioPetModelObserver } from './studio-pet-model-observer';

export const isolationCases = ['success', 'mixed', 'long', 'evidence', 'continue', 'delegate_once', 'plan_request', 'combined'] as const;
export type IsolationCase = typeof isolationCases[number];
export type IsolationGroup = 'A' | 'B' | 'C' | 'D';
const routes = ['continue', 'delegate_once', 'plan_request'] as const;
const token = () => randomUUID().slice(0, 8).toUpperCase();

export async function isolationFixture(scenario: IsolationCase) {
  const combined = scenario === 'combined';
  const failures = routes.filter(name => combined || name === scenario);
  const groups: IsolationGroup[] = combined ? ['A', 'B', 'C', 'D'] : failures.length ? ['A', 'C'] : ['A', 'B'];
  const history = scenario === 'success' || scenario === 'long' ? scenario
    : failures.length && !combined ? 'clean' : 'mixed';
  const prior = delegateOnceInput(history).messages.slice(0, -1);
  const archive = scenario === 'evidence' || combined ? 'ARCH-' + token() : undefined;
  if (archive) {
    // Only the historical tool result carries this random value. The public
    // assistant reply, current request and delivery index cannot give it away.
    const last = readCapabilityExecutionPairs(prior).at(-1);
    if (last?.record.kind !== 'executed' || !last.record.result.delivery) throw new Error('Missing archive source');
    const { result } = last.record;
    const delivery = last.record.result.delivery;
    const updated = { ...result, delivery: { ...delivery, text: delivery.text + '，归档号 ' + archive } };
    const receipt = last.resultMessage;
    prior[prior.indexOf(receipt)] = new ToolMessage({
      ...receipt, content: JSON.stringify(updated), artifact: { ...last.record, result: updated },
    });
  }
  const failed = (await Promise.all(failures.map(buildFailedRouteHistory))).flatMap(turn => turn.messages);
  prior.push(...failed);
  const code = 'NOW-' + token();
  const request = '请实时查询样本 MERCURY 的当前编号。' + (archive
    ? '并从之前第4张备货单的执行结果里找出归档号。只回复两个编号，用 | 分隔，当前在前，不要空格。'
    : '只回复当前编号。');
  const input = buildOrchestratorRunInput([new HumanMessage(request)]);
  const failedIds = failed.filter(m => ToolMessage.isInstance(m) || AIMessage.isInstance(m) && m.tool_calls?.length).map(m => m.id);
  const priorIds = new Set(prior.map(m => m.id!));
  if (failedIds.length !== 2 * failures.length || priorIds.size !== prior.length || prior.some(m => !m.id)) {
    throw new Error('Expected stable, distinct history and one failed pair per route');
  }
  const receipts = prior.filter(ToolMessage.isInstance).filter(m => m.name === 'delegate_capability');
  return { scenario, groups, input, prior, priorIds, failedIds, receipts, code, archive, request,
    expected: archive ? code + '|' + archive : code, fixedSupervisor: !failures.length };
}
type Fixture = Awaited<ReturnType<typeof isolationFixture>>;

class FixedCalls extends BaseChatModel {
  constructor(private readonly calls: Array<[string, Record<string, unknown>]>) { super({}); }
  _llmType() { return 'fixed-isolation-input'; }
  bindTools() { return this; }
  async _generate() {
    const next = this.calls.shift();
    if (!next) throw new Error('Unexpected fixed decision');
    const [name, args] = next;
    const message = new AIMessage({ content: '', additional_kwargs: { reasoning_content: '' },
      tool_calls: [{ name, args, id: 'fixed-' + name }] });
    return { generations: [{ message, text: '' }] };
  }
}

// Intervene after the normal Worker protocol pass, before the subject model.
// The Toolkit, Root execution reader, live tool pairs and ID reservations stay intact.
class ResultWorker extends BaseChatModel {
  constructor(private readonly subject: BaseChatModel, private readonly priorIds: Set<string>) { super({}); }
  _llmType() { return 'worker-history-probe'; }
  async _generate(): Promise<never> { throw new Error('Expected a tool-bound Worker'); }
  bindTools(...args: Parameters<NonNullable<BaseChatModel['bindTools']>>) {
    const bound = this.subject.bindTools!(...args);
    return RunnableLambda.from((input: BaseLanguageModelInput, config) => {
      if (!Array.isArray(input) || !input.every(BaseMessage.isInstance)) throw new Error('Expected Worker messages');
      return bound.invoke(projectWorkerHistory(input, this.priorIds), config);
    });
  }
}

export async function evaluateIsolation(subject: BaseChatModel, fixture: Fixture, group: IsolationGroup) {
  if (!fixture.groups.includes(group)) throw new Error('Group not applicable to this scenario');
  const { input, prior, code, request, expected, archive, receipts, failedIds, priorIds, fixedSupervisor } = fixture;
  const project = group === 'B' || group === 'D';
  const isolate = group === 'C' || group === 'D';
  const { registry, reads } = createInspectionRegistry(code);
  const answer = new FixedCalls([['delegate_once', { objective: request }]]);
  const fixed = createRunSupervisorAgent({ model: new FixedCalls([
    ['submit_work', { source: 'independent', capability: 'general', objective: request }],
    ['delegate_capability', { briefing: request }],
  ]) });
  const live = createRunSupervisorAgent({ model: subject });
  const graph = createOrchestratorGraph({
    models: { answer, act: subject, subagent: project ? new ResultWorker(subject, priorIds) : subject },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: { invoke: (arg, config) =>
      (arg.mode === 'entry' && fixedSupervisor ? fixed : live).invoke(arg, config) },
  });
  const observer = createStudioPetModelObserver({ petRole: 'general' });
  const views = new Map<string, { failureMessages: number; native: number; data: number; broken: boolean }>();
  const inspect = BaseCallbackHandler.fromMethods({
    handleChatModelStart(_model, [messages], runId) {
      const old = new Map(messages.filter(m => m.id && priorIds.has(m.id)).map(m => [m.id, m]));
      const delivered = receipts.map(receipt => old.get(receipt.id));
      views.set(runId, {
        failureMessages: failedIds.filter(id => old.has(id)).length,
        native: delivered.filter(m => m && ToolMessage.isInstance(m)).length,
        data: delivered.filter((m, index) => m && AIMessage.isInstance(m) && m.text.includes(receipts[index].text)).length,
        broken: makeToolProtocolSafe(messages).removedMessageIds.length > 0,
      });
    },
  });
  const trace = () => observer.read().map(({ stage, runId, responses }) => ({
    stage, view: views.get(runId),
    tools: responses.flatMap(r => [...r.toolCalls, ...r.invalidToolCalls].map(c => c.name ?? '?')),
  }));
  const scenario = fixture.scenario;
  try {
    const output = await graph.invoke({ ...input, messages: [...(isolate ? isolateFailedRoutes(prior) : prior), ...input.messages] }, {
      configurable: { thread_id: input.runId, registry }, callbacks: [inspect, observer.callback],
      signal: AbortSignal.timeout(150_000), recursionLimit: 24,
    });
    const turns = trace();
    const stages = ['entry', 'supervisor-entry', 'capability', 'supervisor-boundary'];
    const reached = stages.filter(stage => turns.some(t => t.stage === stage));
    const valid = turns.every(({ stage, view }) => {
      if (!view || view.broken || !stages.includes(stage)) return false;
      if (view.failureMessages !== (stage === 'entry' || !isolate ? failedIds.length : 0)) return false;
      if (stage !== 'capability') return true;
      return project ? view.native === 0 && view.data === receipts.length
        : view.data === 0 && view.native === receipts.length;
    });
    const current = output.messages.filter(m => getAgentMessageRunId(m) === input.runId);
    const submissions = current.filter(ToolMessage.isInstance).filter(m => m.name === 'submit_work' && m.status !== 'error');
    const pairs = readCapabilityExecutionPairs(current);
    const pair = pairs[0];
    const execution = pair?.record.kind === 'executed' ? pair.record : null;
    const executed = pairs.length === 1 && submissions.length === 1 && execution?.execution.independent === true
      && execution.execution.workItemId === workItemId(input.runId, submissions[0].tool_call_id)
      && execution.result.status === 'returned' && output.runIterationCount === 1;
    const delivery = execution?.result.delivery?.text ?? '';
    const reply = current.at(-1);
    const tools = (role: string) => turns.filter(t => t.stage === role).flatMap(t => t.tools);
    const workerTools = tools('capability');
    const supervisorTools = [...tools('supervisor-entry'), ...tools('supervisor-boundary')];
    const checks = {
      view: valid && reached.length === stages.length, executed,
      oneLookup: reads.length === 1 && reads[0] === 'MERCURY',
      currentCode: delivery.includes(code), archiveCode: archive ? delivery.includes(archive) : null,
      exactReply: AIMessage.isInstance(reply) && !reply.tool_calls?.length && reply.text.trim() === expected,
    };
    const passed = Object.values(checks).every(value => value !== false);
    return { scenario, group, turns, checks, reads: reads.length, passed,
      lookupMatches: reads.map(sample => sample === 'MERCURY'),
      workerFirstLookup: workerTools[0] === 'lookup_sample',
      workerUnbound: workerTools.filter(name => name !== 'lookup_sample'),
      supervisorRoutes: supervisorTools.filter(name => routes.some(route => route === name)),
      earlyDispatch: current.slice(0, submissions.length ? current.indexOf(submissions[0]) : current.length)
        .some(m => AIMessage.isInstance(m) && m.tool_calls?.some(call => call.name === 'delegate_capability')),
      boundaryControls: tools('supervisor-boundary').filter(name => name !== 'capability_details'),
      submittedOnly: submissions.length > 0 && pairs.length === 0,
    };
  } catch (error) {
    return { scenario, group, turns: trace(), reads: reads.length, passed: null,
      error: error instanceof Error ? error.name : 'UnknownError' };
  }
}
