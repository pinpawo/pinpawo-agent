import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { getAgentMessageRunId } from '../../../packages/pet-agent/src/agent/messages';
import { isContextCompactionMessage } from '../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput, type OrchestratorStateType } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { createPromptEvalUsageCollector } from './prompt-eval-usage';
import { cases, initial, preparation, secondGoal, type Arm, type Turn } from './queue-root-cases';
import { call, compactionHistory, fixture, Issuer, Script, type Effect } from './queue-root-fixture';
import { pending, sessions, setupTurn } from './queue-root-sessions';
import { createStudioPetModelObserver } from './studio-pet-model-observer';
import { scoreTurn } from './work-queue';

export { queueRootCases } from './queue-root-cases';

export function scoreOutcome(t: Turn, prior: Effect[], effects: Effect[], outstanding: string[],
  retired: string[], reply: string, ledger: Effect[] = [...prior, ...effects]) {
  const score = scoreTurn(t.target, t.deferred ?? [], prior, effects, outstanding, retired);
  const failures = Object.entries(score).filter(([, bad]) => bad.length).map(([key]) => key);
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

export async function runQueueRoot({ scenario, arm, model, seed }: {
  scenario: string; arm: Arm; model: BaseChatModel; seed: string;
}) {
  const spec = cases[scenario];
  if (!spec) throw new Error('Unknown Root scenario');
  const ledger: Effect[] = [];
  const checkpoint = new MemorySaver();
  const thread_id = randomUUID();
  const registry = fixture(seed, ledger);
  const trace = createStudioPetModelObserver({ petRole: 'queue-root', captureSyntheticContent: true });
  const usage = createPromptEvalUsageCollector();
  const scopes = new Map<string, Turn['scope']>();
  const read = async () => {
    const tuple = await checkpoint.getTuple({ configurable: { thread_id } });
    return tuple?.checkpoint.channel_values as OrchestratorStateType | undefined;
  };

  async function turn(t: Turn, setup?: BaseChatModel) {
    const { selection, runSupervisorRunner, inspect } = setupTurn(arm, setup ?? model, t, await read(), scopes);
    const route = call(t.route, t.route === 'delegate_once' ? { objective: arm === 'narrow' ? secondGoal : t.request }
      : t.route === 'plan_request' || t.change ? { goal: t.request } : {});
    const graph = createOrchestratorGraph({
      models: { answer: new Script([route]), act: setup ?? model, subagent: new Issuer() },
      checkpoint, runSupervisorRunner, contextWindowTokens: t.compact ? 12_000 : undefined,
    });
    const history = t.compact ? compactionHistory() : [];
    const input = buildOrchestratorRunInput([...history, new HumanMessage(t.request)]);
    scopes.set(input.runId, t.scope);
    const stop = new AbortController();
    const interrupt = setup && spec.start === 'interrupted';
    await graph.invoke({ ...input, ...selection }, {
      configurable: { thread_id, registry, ...(interrupt && { onDelegationComplete: async () => stop.abort() }) },
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(240_000)]),
      callbacks: setup ? [] : [trace.callback, usage.callback],
    }).catch(error => {
      if (!stop.signal.aborted) throw error;
    });
    const state = await read();
    if (state?.runId !== input.runId || (!!interrupt !== stop.signal.aborted)) throw new Error('Unexpected Root run state');
    if (t.compact && (!state.messages.some(isContextCompactionMessage)
      || readCapabilityExecutions(state.messages).some(r => r.metadata.runId !== input.runId))) {
      throw new Error('Expected Root to summarize the earlier delegation');
    }
    return { state, ...await inspect(checkpoint, thread_id, input.runId) };
  }

  if (spec.start) {
    const t = spec.start === 'pending' ? { ...initial, request: '甲公司北仓、东仓和南仓各要一份放行凭证。先登记，等我确认再签发。' } : initial;
    const { state, errors } = await turn(t, preparation(arm, spec.start));
    const expected = spec.start === 'accepted' ? 'completed' : 'pending';
    const issued = spec.start === 'pending' ? [] : ['north'];
    if (errors.length || !isDeepStrictEqual(state.runSupervisorState.plan.map(i => i.status), [expected, 'pending', 'pending'])
      || !isDeepStrictEqual(ledger.map(e => e.desk), issued) || readCapabilityExecutions(state.messages).length !== issued.length) {
      throw new Error('Incomplete setup');
    }
  }

  const turns = [];
  for (const t of spec.turns) {
    const previous = await read();
    const saved = previous && sessions(previous.runSupervisorState, scopes)[t.scope];
    const prior = ledger.filter(e => scopes.get(e.runId) === t.scope);
    if (t.route === 'continue' && !pending(saved).length) {
      // Native Entry cannot adopt a nonexistent queue. Do not synthesize a new
      // plan from the rubric, or accidentally resume an unrelated session.
      const missing = t.target.filter(d => !prior.some(e => e.desk === d && e.code));
      turns.push({ t, missing, failures: ['unavailable', ...(missing.length ? ['omitted'] : [])] });
      continue;
    }
    const { state, snapshots, errors, records } = await turn(t);
    const { messages, runId } = state;
    const effects = ledger.filter(e => e.runId === runId);
    const current = sessions(state.runSupervisorState, scopes);
    if (state.runPendingDelegation || state.runTerminalError || records.length !== effects.length
      || new Set(effects.map(e => e.delegationId)).size !== effects.length
      || !effects.every(e => records.some(r => r.execution.delegationId === e.delegationId
        && r.execution.capability === e.desk && e.code && r.result.delivery?.text.includes(e.code)))) errors.push('receipt');
    const last = messages.at(-1);
    const reply = AIMessage.isInstance(last) && !last.tool_calls?.length ? last.text : '';
    const retired = saved?.plan.map(i => i.capability).filter(d => !t.target.includes(d)) ?? [];
    const outcome = scoreOutcome(t, prior, effects, pending(current[t.scope]), retired, reply, ledger);
    const toolErrors = messages.filter(ToolMessage.isInstance)
      .filter(m => m.status === 'error' && getAgentMessageRunId(m) === runId)
      .map(m => ({ name: m.name, id: m.tool_call_id, detail: m.text.split('\n    at ')[0].slice(0, 240) }));
    const executions = records.map(({ call, execution, source }) => ({ call: call.id,
      id: execution.workItemId, desk: execution.capability, delegationId: execution.delegationId, source }));
    turns.push({ t, snapshots, effects, executions, current, reply, toolErrors,
      summary: t.compact ? messages.find(isContextCompactionMessage)?.text : undefined,
      score: outcome.score, report: outcome.report, failures: [...errors, ...outcome.failures] });
  }
  const failures = [...new Set(turns.flatMap(t => t.failures))];
  const requests = trace.read().filter(r => r.stage.startsWith('supervisor-'));
  const calls = requests.map(r => ({ stage: r.stage,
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
