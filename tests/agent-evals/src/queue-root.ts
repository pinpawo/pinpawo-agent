import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import {
  getAgentMessageRunId, modelContextMessages, queryAgentMessages, setAgentMessageMetadata,
} from '../../../packages/pet-agent/src/agent/messages';
import { isContextCompactionMessage } from '../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput, type OrchestratorStateType } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { createPromptEvalUsageCollector } from './prompt-eval-usage';
import { initial, preparation, scenarioFor, type RootCase, type Turn } from './queue-root-cases';
import { call, compactionHistory, fixture, Issuer, Script, type Effect } from './queue-root-fixture';
import { inspect, pending } from './queue-root-sessions';
import { createStudioPetModelObserver } from './studio-pet-model-observer';
import { scoreTurn } from './work-queue';

export { queueRootCases } from './queue-root-cases';

export function scoreOutcome(t: Turn, history: Effect[], effects: Effect[], reply: string) {
  // A new order for the same desk needs its own receipt. The rubric is
  // independent of whether the Supervisor kept old tasks, renamed or removed them.
  const prior = t.fresh ? [] : history;
  const { omitted, duplicate, obsolete, unauthorized } =
    scoreTurn(t.target, t.deferred ?? [], prior, effects, [], t.cancelled ?? []);
  // Conditional authorization starts with the actual notice, regardless of
  // which controls the model used or how many times it tried to dispatch.
  if (t.noticeFrom) {
    for (const effect of effects) {
      if (effect.desk === t.noticeFrom && effect.code) break;
      if (effect.desk !== t.noticeFrom && !unauthorized.includes(effect.desk)) unauthorized.push(effect.desk);
    }
  }
  const score = { omitted, duplicate, obsolete, unauthorized };
  const failures = Object.entries(score).filter(([, bad]) => bad.length).map(([key]) => key);
  const ledger = [...history, ...effects];
  // Only opaque identifiers are graded. Order, formatting, tool selection,
  // plan length, batching, number of attempts and prose are unconstrained.
  const reported = new Set(reply.match(/(?<![A-Za-z0-9-])WH-[A-Za-z0-9-]+/g));
  const expected = t.target.filter(d => !t.deferred?.includes(d))
    .map(d => [...prior, ...effects].find(e => e.desk === d && e.code)?.code);
  const other = [...reported].filter(code => !expected.includes(code));
  const unknown = other.filter(code => !ledger.some(e => e.code === code));
  const missing = expected.filter(code => !code || !reported.has(code));
  // A separate note about a real earlier receipt is not a fabricated code.
  // It still fails if the user explicitly requested only the current codes.
  if (missing.length || unknown.length || (t.onlyCurrent && other.length)) failures.push('report');
  return { score, failures, report: { missing, unknown, other } };
}

function pastConversation(t: Turn) {
  if (!t.history) return t.compact ? compactionHistory() : [];
  const history = t.history.flatMap(([user, reply], index) => {
    const runId = randomUUID();
    const answer = new AIMessage(reply);
    // Trigger the real Root compactor once, with the watermark in the retired prefix.
    if (t.compact && !index) answer.usage_metadata = { input_tokens: 11_000, output_tokens: 1, total_tokens: 11_001 };
    return [new HumanMessage(user), answer].map(m => setAgentMessageMetadata(m, { runId }));
  });
  return history;
}

export async function runQueueRoot({ scenario, model, seed, observe }: {
  scenario: string | RootCase; model: BaseChatModel; seed: string;
  observe?: BaseChatModel;
}) {
  const spec = typeof scenario === 'string' ? scenarioFor(scenario, seed) : scenario;
  const ledger: Effect[] = [];
  const checkpoint = new MemorySaver();
  const thread_id = randomUUID();
  const registry = fixture(seed, ledger, false, false, spec.westNotice);
  const trace = createStudioPetModelObserver({ petRole: 'queue-root', captureSyntheticContent: true });
  const usage = createPromptEvalUsageCollector();
  const read = async () => {
    const tuple = await checkpoint.getTuple({ configurable: { thread_id } });
    return tuple?.checkpoint.channel_values as OrchestratorStateType | undefined;
  };

  async function turn(t: Turn, setup?: BaseChatModel) {
    // Entry only offers continue with pending work. Keep the conversation
    // available when the previous reply left no explicit plan to adopt.
    const routeUsed = t.route === 'continue' && !pending((await read())?.workQueue).length
      ? 'plan_request' : t.route;
    const answer = routeUsed === 'auto' ? model : new Script([call(routeUsed, routeUsed === 'delegate_once' ? { objective: t.request }
      : routeUsed === 'plan_request' || t.change ? { goal: t.request } : {})]);
    const graph = createOrchestratorGraph({
      models: { answer, act: setup ?? model, subagent: new Issuer(), observe },
      checkpoint, contextWindowTokens: t.compact ? 12_000 : undefined,
    });
    const input = buildOrchestratorRunInput([new HumanMessage(t.request)]);
    // buildOrchestratorRunInput stamps all user inputs as current. Retain the
    // distinct older run IDs on replayed exchanges so the prefix lands correctly.
    input.messages.unshift(...pastConversation(t));
    const stop = new AbortController();
    const interrupt = setup && spec.start === 'interrupted';
    await graph.invoke(input, {
      configurable: { thread_id, registry, ...(interrupt && { onDelegationComplete: async () => stop.abort() }) },
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(240_000)]),
      callbacks: setup ? [] : [trace.callback, usage.callback],
    }).catch(error => {
      if (!stop.signal.aborted) throw error;
    });
    const state = await read();
    if (state?.runId !== input.runId || (!!interrupt !== stop.signal.aborted)) throw new Error('Unexpected Root run state');
    if (t.compact && (!state.messages.some(isContextCompactionMessage)
      || readCapabilityExecutions(modelContextMessages(state.messages)).some(r => r.metadata.runId !== input.runId))) {
      throw new Error('Expected Root to summarize the earlier delegation');
    }
    const routed = state.messages.filter(ToolMessage.isInstance).find(m =>
      getAgentMessageRunId(m) === input.runId && m.status !== 'error'
      && ['plan_request', 'delegate_once', 'continue'].includes(m.name ?? ''));
    return { state, routeUsed: routed?.name ?? null, ...await inspect(checkpoint, thread_id, input.runId) };
  }

  if (spec.start) {
    const t = { ...initial, request: spec.setupRequest ?? (spec.start === 'pending'
      ? '这批货要北仓、东仓和南仓各一份放行凭证。先登记，等我确认再签发。'
      : '这批货要北仓、东仓和南仓各一份放行凭证，每仓只能签发一次。先办北仓，其他等我确认。') };
    const { state, errors } = await turn(t, preparation(spec.start));
    const expected = spec.start === 'accepted' ? 'completed' : 'pending';
    const issued = spec.start === 'pending' ? [] : ['north'];
    if (errors.length || !isDeepStrictEqual(state.workQueue?.items.map(i => i.status), [expected, 'pending', 'pending'])
      || !isDeepStrictEqual(ledger.map(e => e.desk), issued) || readCapabilityExecutions(state.messages).length !== issued.length) {
      throw new Error('Incomplete setup');
    }
  }

  const turns = [];
  for (const t of spec.turns) {
    const prior = ledger.slice();
    const offset = trace.read().length;
    const { state, routeUsed, snapshots, errors, records } = await turn(t);
    const { messages, runId, workQueue: current, workQueueRunId } = state;
    const effects = ledger.filter(e => e.runId === runId);
    if (state.runPendingDelegation || state.runTerminalError || records.length !== effects.length
      || new Set(effects.map(e => e.delegationId)).size !== effects.length
      || !effects.every(e => records.some(r => r.execution.delegationId === e.delegationId
        && r.execution.capability === e.desk && e.code && r.result.delivery?.text.includes(e.code)))) errors.push('receipt');
    const last = messages.at(-1);
    const reply = AIMessage.isInstance(last) && !last.tool_calls?.length ? last.text : '';
    const outcome = scoreOutcome(t, prior, effects, reply);
    const toolErrors = messages.filter(ToolMessage.isInstance)
      .filter(m => m.status === 'error' && getAgentMessageRunId(m) === runId)
      .map(m => ({ name: m.name, id: m.tool_call_id, detail: m.text.split('\n    at ')[0].slice(0, 240) }));
    const entryGoal = queryAgentMessages(messages).goals({ runId }).select().messages[0]?.text ?? null;
    const executions = records.map(({ call, execution }) => ({ call: call.id,
      id: execution.workItemId, desk: execution.capability, delegationId: execution.delegationId }));
    const requests = trace.read().slice(offset);
    const entrySnapshot = requests.find(r => r.stage === 'entry')?.prompts[0]?.messages
      .find(m => m.role === 'human' && m.text?.startsWith('<supervisor_snapshot '))?.text;
    const supervisorCalls = requests.filter(r => r.stage.startsWith('supervisor-')).length;
    turns.push({ t, routeUsed, entrySnapshot, supervisorCalls, snapshots, effects, executions, entryGoal, current, workQueueRunId, reply, toolErrors,
      summary: t.compact ? messages.find(isContextCompactionMessage)?.text : undefined,
      score: outcome.score, report: outcome.report, failures: [...errors, ...outcome.failures] });
  }
  const failures = [...new Set(turns.flatMap(t => t.failures))];
  const requests = trace.read().filter(r => r.stage.startsWith('supervisor-'));
  // Synthetic messages stay in the ignored local report for diagnosing decisions.
  const calls = requests.map(r => ({ stage: r.stage, prompts: r.prompts.map(p => p.messages),
    tools: r.responses.flatMap(response => [...response.toolCalls, ...response.invalidToolCalls])
      .map(({ id, name, args }) => ({ id, name, args })),
  }));
  const batches = { mixed: 0, delegations: 0, other: 0 };
  for (const { tools } of calls) {
    if (tools.length < 2) continue;
    const delegates = tools.filter(c => c.name === 'delegate_capability').length;
    if (delegates && tools.some(c => c.name === 'update_plan')) batches.mixed++;
    else if (delegates > 1) batches.delegations++;
    else batches.other++;
  }
  return { passed: !failures.length, failures, ledger, turns, calls, batches, modelCalls: calls.length, usage: usage.read() };
}
