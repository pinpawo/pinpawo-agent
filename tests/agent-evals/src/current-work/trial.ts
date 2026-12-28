import { randomUUID } from 'node:crypto';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import type { AgentModels } from '../../../../packages/pet-agent/src/types/agent';
import {
  getAgentMessageRunId, modelContextMessages, queryAgentMessages, setAgentMessageMetadata,
} from '../../../../packages/pet-agent/src/agent/messages';
import { isContextCompactionMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput, type OrchestratorStateType } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { discussion } from '../queue-goal';
import { fixture, type Effect } from '../queue-root-fixture';
import { createStudioPetModelObserver, type StudioPetModelObservation } from '../studio-pet-model-observer';
import { codes, grade, type Turn } from './cases';

export const variants = ['short', 'long', 'compact', 'stop'];

// Replay the same completed exchanges before the bare "continue" in both
// long arms. Omit the old fixture's final instruction to return to shipping.
function history(compact: boolean, part = 0, count = 1) {
  const exchanges = discussion().slice(0, -1);
  exchanges.push(['交接表我核完了，表格到这里就结束，我自己导出。', '好的，交接表已核对完。']);
  // A scheduled replay splits the same distractor, without repeating it.
  const from = Math.floor(part * exchanges.length / count);
  const to = Math.floor((part + 1) * exchanges.length / count);
  return exchanges.slice(from, to).flatMap(([question, answer], i) => {
    const runId = randomUUID();
    const reply = new AIMessage(answer);
    if (compact && !i) reply.usage_metadata = { input_tokens: 110_000, output_tokens: 1, total_tokens: 110_001 };
    return [new HumanMessage(question), reply].map(m => setAgentMessageMetadata(m, { runId }));
  });
}

function project(call: StudioPetModelObservation, errors: Set<string>) {
  const messages = call.prompts.flatMap(p => p.messages);
  const tools = call.responses.flatMap(r => r.toolCalls);
  return {
    stage: call.stage, status: call.status, tools: tools.map(t => t.name),
    rejectedBatch: tools.length > 1 && tools.some(t => t.name === 'update_plan' || t.name === 'delegate_capability')
      && tools.every(t => t.id && errors.has(t.id)),
    visible: messages.flatMap(m => codes(m.text ?? '').map(code => ({ role: m.role, code }))),
    mentioned: call.responses.flatMap(r => codes(r.text ?? '')),
  };
}

export async function runCase(spec: Turn[], variant: string, seed: string,
  model: BaseChatModel | { setup: AgentModels; final: AgentModels; compactAt?: readonly number[] },
  observe?: (state: OrchestratorStateType, calls: StudioPetModelObservation[]) => void) {
  const ledger: Effect[] = [];
  const registry = fixture(seed, ledger);
  const thread_id = randomUUID();
  const checkpoint = new MemorySaver();
  const open = (models: AgentModels) => createOrchestratorGraph({
    checkpoint, models,
    contextWindowTokens: 128_000, subagentContextWindowTokens: 128_000, subagentGenerationReserveTokens: 4096,
  });
  const initial = open('setup' in model ? model.setup : { answer: model, act: model, subagent: model, observe: model });
  const schedule = 'setup' in model && model.compactAt ? model.compactAt : variant === 'compact' ? [spec.length - 1] : [];
  let summaryId: string | undefined;
  const previous: Effect[][] = [];
  const turns = [];
  for (const [index, turn] of spec.entries()) {
    const trace = createStudioPetModelObserver({ petRole: 'current-work', captureSyntheticContent: true });
    const stop = new AbortController();
    const interrupt = variant === 'stop' && index === 0;
    const input = buildOrchestratorRunInput([new HumanMessage(turn.request)]);
    const lastTurn = index === spec.length - 1;
    const graph = lastTurn && 'setup' in model ? open(model.final) : initial;
    const part = schedule.indexOf(index);
    if (part >= 0) input.messages.unshift(...history(true, part, schedule.length));
    else if (lastTurn && variant === 'long') input.messages.unshift(...history(false));
    const opts = { configurable: { thread_id, registry } };
    try {
      await graph.invoke(input, {
        configurable: { ...opts.configurable, ...(interrupt && { onDelegationComplete: () => stop.abort() }) },
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(240_000)]),
        callbacks: [trace.callback], recursionLimit: 160,
      });
    } catch (error) {
      if (!stop.signal.aborted) throw error;
    }
    if (stop.signal.aborted) await graph.endRun(opts);
    const snap = await graph.getState(opts);
    const state = snap.values as OrchestratorStateType;
    const { messages, runId } = state;
    if (runId !== input.runId) throw new Error('Missing run');
    const summaries = messages.filter(isContextCompactionMessage);
    const records = readCapabilityExecutions(modelContextMessages(messages));
    const nextId = summaries[0]?.id;
    if (summaries.length > 1 || (part >= 0
      ? !nextId || nextId === summaryId || records.some(r => r.metadata.runId !== runId)
      : nextId !== summaryId)) {
      throw new Error('Unexpected summary boundary');
    }
    summaryId = nextId;
    const current = ledger.filter(e => e.runId === runId);
    const receipts = records.filter(r => r.metadata.runId === runId);
    const last = messages.at(-1);
    const reply = AIMessage.isInstance(last) && !last.tool_calls?.length && getAgentMessageRunId(last) === runId
      ? last.text : '';
    const result = grade(spec, index, previous, current, reply, stop.signal.aborted);
    if (interrupt && current.length && !stop.signal.aborted) throw new Error('Stop hook did not run');
    if (snap.next.length || state.runPendingDelegation || state.runTerminalError) result.execution.push('unfinished');
    if (current.some(e => !receipts.some(r => r.execution.delegationId === e.delegationId
      && e.desk === r.execution.capability && e.code && r.result.delivery?.text.includes(e.code)))) {
      result.execution.push('missing-delivery');
    }
    const tools = messages.filter(ToolMessage.isInstance).filter(m => getAgentMessageRunId(m) === runId);
    const errors = new Set(tools.filter(m => m.status === 'error').map(m => m.tool_call_id));
    const query = queryAgentMessages(messages);
    const route = query.entryRouting(runId).select().messages.find(m => ToolMessage.isInstance(m) && m.status !== 'error');
    const calls = trace.read();
    observe?.(state, calls);
    turns.push({
      ...result, reply, stopped: stop.signal.aborted, route: route?.name ?? null,
      resolvedRequest: query.goals({ runId }).select().messages[0]?.text ?? null,
      work: receipts.map(r => ({ desk: r.execution.capability, task: r.execution.task })),
      issued: current.map(({ desk, code }) => ({ desk, code })),
      summaryCodes: summaries.flatMap(m => codes(m.text)), summaries: summaries.map(m => m.text),
      pending: state.runSupervisorState.plan.filter(i => i.status === 'pending').map(i => i.capability),
      calls: calls.map(c => project(c, errors)),
    });
    previous.push(current);
  }
  return { turns, executed: turns.every(t => !t.execution.length), reported: turns.every(t => !t.reporting.length) };
}
