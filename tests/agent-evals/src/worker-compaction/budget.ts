// This module substitutes only the budget factory in the disposable eval process.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { annotateSummaries, briefSystem, evidenceArms, type EvidenceArm } from './evidence-prompts';
import { handoffMessage, handoffPrompt, type Brief } from './brief';
import { scopeMarker, timingSystem } from './timing';
import type { taskView } from './task-view';
import type { prepare } from './paired';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { Command, isCommand } from '@langchain/langgraph';
import { getAgentMessageMetadata, setAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import { ClearToolUsesEdit, countTokensApproximately, summarizationMiddleware } from 'langchain';
import { createSubagentBudgetMiddleware as production } from '../../../../packages/pet-agent/src/subagent/budgetMiddleware';
import { isDelegationBriefingMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing';
import { readSubagentGuardStopReason } from '../../../../packages/pet-agent/src/subagent/guardStop';

export * from '../../../../packages/pet-agent/src/subagent/budgetMiddleware';

export type Arm = 'A' | 'B' | 'C' | 'D';
export type CarryPolicy = 'base' | 'summary' | 'tail' | 'plain';
export function isPrivateSummary(message: BaseMessage | undefined) {
  return !!message && getAgentMessageMetadata(message).source === 'worker_summary';
}
export type Cut = { id: string; iteration: number; before: number; after: number; summary?: string };
export type Trial = {
  replay?: (id: string, messages: BaseMessage[]) => AIMessage;
  stage?: { handoffs: string[]; compacted: string[] };
  brief?: Brief;
  refreshWorker?: (prior: BaseMessage, delta: BaseMessage[], signal?: AbortSignal) => Promise<string>;
  arm: Arm; model: BaseChatModel; cuts: Cut[]; workers: string[]; thresholds: number; finalCalls: number;
  stops: string[]; tasks: string[];
  pair?: ReturnType<typeof prepare>;
  // Paired file revisions reuse all three identical pre-edit cuts.
  fileCut?: ReturnType<typeof prepare>['shared'];
  summaryPrompt?: string;
  setupSummary?: BaseChatModel;
  taskContext?: string;
  carry?: CarryPolicy;
  neutralResultId?: string;
  evidenceArm?: EvidenceArm;
  task?: ReturnType<typeof taskView>;
  includeInherited?: 'plain' | 'marked' | 'both';
  // Scoped to a historical replay, including the explicit stop-after-write probe.
  transcripts?: Map<string, BaseMessage[]>;
  onInput?: (id: string, messages: BaseMessage[], raw: BaseMessage[]) => void;
};
export const trial = new AsyncLocalStorage<Trial>();

function lastIndex(messages: BaseMessage[], matches: (m: BaseMessage) => boolean) {
  for (let i = messages.length - 1; i >= 0; i--) if (matches(messages[i])) return i;
  return -1;
}

// For the text-only comparison give the summarizer the subject of each
// returned result, without replaying calls or turning call IDs into citations.
// Unanswered requests have no corresponding result.
function resultMessages(messages: BaseMessage[]) {
  const subjects = new Map<string, string>();
  const data: BaseMessage[] = [];
  for (const m of messages) {
    if (AIMessage.isInstance(m) && m.tool_calls?.length) {
      for (const call of m.tool_calls) {
        if (call.id) subjects.set(call.id, Object.entries(call.args).map(([k, v]) => k + '=' + v).join(', '));
      }
      if (m.text) data.push(new AIMessage(m.text));
    } else if (ToolMessage.isInstance(m)) {
      const subject = subjects.get(m.tool_call_id);
      data.push(new ToolMessage({ tool_call_id: m.tool_call_id,
        content: [subject, m.status === 'error' && 'error', m.text].filter(Boolean).join('\n') }));
    } else data.push(m);
  }
  return data;
}

// The baseline keeps the last complete exchange. In plain mode even a single
// completed parallel batch can be summarized. Never change checkpoint data.
export async function shorten(briefing: BaseMessage, messages: BaseMessage[], model: BaseChatModel, clear: boolean,
  window: number, runtime: object, options: Pick<Trial, 'summaryPrompt'> & {
    shared?: ReturnType<typeof prepare>['shared']; manifestOnly?: boolean; inherited?: BaseMessage[]; plain?: boolean;
    foldNote?: string; writeSummary?: () => Promise<string>;
  } = {}):
  Promise<{ view: BaseMessage[]; summary?: string } | undefined> {
  const { shared, summaryPrompt, manifestOnly, plain } = options;
  const tail = plain ? messages.length : lastIndex(messages, AIMessage.isInstance);
  if (tail <= 0 || !messages.slice(0, tail).some(m =>
    ToolMessage.isInstance(m) && (!manifestOnly || m.name === 'read_manifest'))) return;
  const copy = [...messages];
  if (clear) {
    const edit = new ClearToolUsesEdit({
      trigger: { messages: 1 }, keep: { messages: messages.length - tail - 1 },
      excludeTools: ['register_shipment'],
    });
    await edit.apply({ messages: copy, model, countTokens: countTokensApproximately });
    return { view: copy };
  }
  if (shared || options.writeSummary) {
    const generate = options.writeSummary ?? (async () => {
      const reduced = await shorten(briefing, copy, model, false, window, runtime,
        { summaryPrompt, plain, foldNote: options.foldNote });
      if (!reduced?.summary) throw new Error('Missing paired summary');
      return reduced.summary;
    });
    const summary = shared ? await shared([briefing, ...copy], generate) : await generate();
    return { summary, view: [new HumanMessage({ content: summary, id: randomUUID(),
      additional_kwargs: { lc_source: 'summarization' } }), ...copy.slice(tail)] };
  }
  // Use LangChain's template handling, model invocation and safe cut. Do not
  // apply its REMOVE_ALL_MESSAGES write to the Worker's shared state.
  const input = [...(options.inherited ?? []), briefing, ...(plain ? resultMessages(copy) : copy)];
  if (options.foldNote) input.push(handoffMessage(options.foldNote));
  const native = summarizationMiddleware({
    model, trigger: { messages: 1 }, keep: { messages: messages.length - tail },
    trimTokensToSummarize: plain ? Math.max(window, countTokensApproximately(input)) : window, summaryPrompt,
  });
  const hook = native.beforeModel!;
  const invoke = typeof hook === 'function' ? hook : hook.hook;
  const update = await invoke({ messages: input }, { ...runtime, context: {} } as Parameters<typeof invoke>[1]);
  const view = update?.messages?.slice(1) as BaseMessage[] | undefined;
  if (!view?.length || view[0].additional_kwargs.lc_source !== 'summarization') return;
  if (plain && view.length !== 1) throw new Error('Incomplete text-only compaction');
  // The native replacement inherits the first ID. Our view retains that prefix.
  view[0].id = randomUUID();
  const summary = view[0].text;
  if (summary.includes('Error generating summary:') || summary.includes('Previous conversation was too long')) {
    throw new Error('Native summary unavailable');
  }
  return { view, summary };
}

export function createSubagentBudgetMiddleware(options: Parameters<typeof production>[0]) {
  const experiment = trial.getStore();
  if (!experiment) return production(options);
  const { arm, workers, cuts, model, brief } = experiment;
  const id = options.invocationId;
  const index = workers.push(id) - 1;
  // Ignore only the usage anchors retired by this experiment's own cuts.
  const retired = new Set<string>();
  const budget = production({
    ...options, isCurrentMessage: message => options.isCurrentMessage(message) && !retired.has(message.id!),
  });
  if (experiment.carry) {
    const after = budget.handoff.afterModel!;
    const original = typeof after === 'function' ? after : after.hook;
    budget.handoff.afterModel = {
      canJumpTo: ['model'],
      hook: (state, runtime) => isPrivateSummary(state.messages.at(-1))
        ? { jumpTo: 'model' as const } : original(state, runtime),
    };
  }
  const wrap = budget.handoff.wrapModelCall!;
  let projection: { view: BaseMessage[]; length: number } | undefined;
  let latest: string | undefined;
  budget.handoff.wrapModelCall = async (request, handler) => {
    const raw = request.messages;
    const messages = projection ? [...projection.view, ...raw.slice(projection.length)] : raw;
    // Render the selected private history for the summarizer and optionally
    // for the Worker. Keep markers out of graph state and the next projection.
    const start = lastIndex(messages, isDelegationBriefingMessage) + 1;
    const mode = experiment.includeInherited;
    const prior = mode && start ? lastIndex(messages.slice(0, start - 1), isPrivateSummary) : -1;
    const inherited = prior < 0 ? [] : messages.slice(prior, start - 1);
    if (inherited.length && mode !== 'plain') {
      inherited.unshift(new HumanMessage('此前委派的历史（包括摘要之后的操作和结果）'));
      inherited.push(new HumanMessage('本次委派从这里开始'));
    }
    const factors = experiment.evidenceArm && evidenceArms[experiment.evidenceArm];
    if (factors?.brief) request = { ...request, systemMessage: briefSystem(request.systemMessage) };
    if (brief?.timing === 'D') request = { ...request, systemMessage: timingSystem(request.systemMessage) };
    const marked = (view: BaseMessage[], active = latest, replayWriter = false) => {
      const voice = replayWriter ? undefined : brief?.voice;
      // The attached note is never an input to C's history summarizer. Show
      // only the latest note, in chronological order relative to newer results.
      if (active) view = [...view.slice(0, start + 1), handoffMessage(active, false, voice), ...view.slice(start + 1)];
      if (mode !== 'both' || prior < 0) return view;
      // After this delegation's first rolling update the old summary is
      // already folded in. Keep the original goal, request and briefing.
      if (brief?.selfSummary && view[start]?.additional_kwargs.lc_source === 'summarization') {
        return [...view.slice(0, prior), ...view.slice(start - 1)];
      }
      const old = !active && brief?.arm === 'C' && messages[prior].additional_kwargs.evalHandoff;
      const section = typeof old === 'string' && old
        ? [inherited[0], handoffMessage(old, true, voice), ...inherited.slice(1)] : inherited;
      const note = experiment.taskContext ? [new HumanMessage(experiment.taskContext)] : [];
      return [...view.slice(0, prior), ...section, ...note, ...view.slice(start - 1)];
    };
    const workerView = (view: BaseMessage[], active = latest, replayWriter = false) => {
      const history = marked(view, active, replayWriter);
      if (brief?.timing === 'C') return history.flatMap(m =>
        m.additional_kwargs.lc_source === 'summarization' ? [scopeMarker(), m] : [m]);
      if (experiment.task) return experiment.task.render(history);
      return factors?.note ? annotateSummaries(history, isPrivateSummary) : history;
    };
    experiment.tasks[index] ??= messages.find(isDelegationBriefingMessage)?.text ?? '';
    const measured = (m: BaseMessage[]) => countTokensApproximately([request.systemMessage, ...m], request.tools);
    const forward: typeof handler = next => {
      if (experiment.replay) return experiment.replay(id, next.messages);
      if (experiment.pair?.replies.length) return experiment.pair.replies.shift()!;
      experiment.task?.observe(next.systemMessage ?? request.systemMessage, next.messages, next.tools ?? request.tools);
      experiment.onInput?.(id, next.messages, raw);
      if (next.toolChoice === 'none') experiment.finalCalls++;
      return handler(next);
    };
    // Ask the actual production policy. Its context Command precedes the final
    // provider call. B/C can consume this proposal without committing the notice.
    const step = await wrap({ ...request, messages: workerView(messages) }, forward);
    if (!isCommand(step)) return step;
    const notices = (step.update as { messages?: BaseMessage[] })?.messages ?? [];
    for (const message of notices) {
      const reason = readSubagentGuardStopReason(message);
      if (reason) experiment.stops.push(reason);
    }
    const notice = notices.find(m => ToolMessage.isInstance(m) && m.name === 'runtime_budget_status');
    if (!notice || JSON.parse(notice.text).reason !== 'context_window') return step;
    experiment.thresholds++;
    if (experiment.stage && arm === 'A') experiment.stage.handoffs.push(id);
    if (arm === 'A' || !start) return step;
    const summarizer = experiment.task?.models[cuts.length - 1] ?? experiment.setupSummary ?? model;
    const segment = messages.slice(start);
    let writeSummary: (() => Promise<string>) | undefined;
    if (brief?.selfSummary) {
      const writer = model.bindTools?.(request.tools, { tool_choice: 'none' }) ?? model;
      const system = request.systemMessage;
      const prompt = new HumanMessage(experiment.summaryPrompt!);
      const write = async (history: BaseMessage[], signal?: AbortSignal) => {
        const response = await writer.invoke([system, ...history, prompt],
          { metadata: { lc_source: 'summarization', evalWorkerSummary: true }, signal });
        return response.text.trim();
      };
      writeSummary = () => write(workerView(messages), request.runtime.signal);
      // At the boundary only the original Worker's prefix is reusable.
      // The previous record and all newer results come from the child graph.
      if (!index && !cuts.length) {
        const prefix = messages.slice(0, start);
        experiment.refreshWorker = (prior, delta, signal) =>
          write([...prefix, ...(brief.timing === 'C' ? [scopeMarker()] : []), prior, ...delta], signal);
      }
    }
    let note: string | undefined;
    if (brief && brief.arm !== 'A' && segment.some(m => ToolMessage.isInstance(m) && m.name === 'read_manifest')) {
      // Replay the original author's inputs until the first autonomous decision.
      // From there each Worker must describe only its own trajectory.
      const writer = experiment.setupSummary ?? model.bindTools?.(request.tools, { tool_choice: 'none' }) ?? model;
      const history = workerView(messages, latest, !!experiment.setupSummary);
      const response = await writer.invoke([request.systemMessage, ...history, new HumanMessage(handoffPrompt)],
        { metadata: { evalWorkerHandoff: true }, signal: request.runtime.signal });
      note = response.text.trim();
    }
    const reduced = await shorten(messages[start - 1], segment, summarizer, arm === 'C',
      options.contextWindowTokens!, request.runtime, {
        inherited, plain: experiment.carry === 'plain', foldNote: brief?.arm === 'B' ? note : undefined,
        // Preserve the original live freight trigger across every prompt arm.
        manifestOnly: !experiment.fileCut, shared: experiment.fileCut ?? (cuts.length ? undefined : experiment.pair?.shared),
        summaryPrompt: experiment.summaryPrompt, writeSummary,
      });
    if (!reduced) return step;
    // The second summary folds post-cut results into the previous delegation
    // in carry.ts. Only the live budget cuts have a Worker to write a note.
    const ordinal = cuts.length + 1 + (index === 0 ? 0 : 1);
    if (brief?.fault === ordinal) {
      reduced.summary = brief.replacement!;
      reduced.view[0].content = reduced.summary;
    }
    const independent = brief?.arm === 'C' ? note : undefined;
    const view = [...messages.slice(0, start), ...reduced.view];
    const before = measured(workerView(messages)), after = measured(workerView(view, independent));
    if (after >= before) return step;
    latest = independent;
    projection = { view, length: raw.length };
    for (const m of raw) if (AIMessage.isInstance(m) && m.id) retired.add(m.id);
    cuts.push({ id, iteration: JSON.parse(notice.text).iteration, before, after, summary: reduced.summary });
    if (experiment.carry) {
      // Let the child's normal reducer stamp the owner. Commit before the next
      // model call so an AI call and its tool results can never be split.
      const [summary, retained] = reduced.view;
      if (!reduced.summary || (experiment.carry !== 'plain' && !retained?.id)) throw new Error('Incomplete cut');
      const record = setAgentMessageMetadata(new HumanMessage({ id: summary.id, content: summary.text,
        additional_kwargs: latest ? { evalHandoff: latest } : {} }), {
        synthetic: true, source: 'worker_summary', ...(retained && { retainedFrom: retained.id }),
      });
      // Skip the appended record on the next call. Its summary is already in the projection.
      projection.length++;
      return new Command({ update: { messages: [record] } });
    }
    // D keeps the original notice. On re-entry it sees the reduced view
    // plus that notice and gets the same text-only final call as A.
    return arm === 'D' ? step : wrap({ ...request, messages: view }, forward);
  };
  return budget;
}
