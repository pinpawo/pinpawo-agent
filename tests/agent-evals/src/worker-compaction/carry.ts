// Loaded only by the disposable eval process. The child graph, not a side
// cache or a ledger of receipts, owns all messages supplied to this query.
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { Command } from '@langchain/langgraph';
import { stageHistory } from './stage-history';
import {
  getAgentMessageMetadata, queryAgentMessages, toolProtocolSafeMessages, type DelegationMessageScope,
} from '../../../../packages/pet-agent/src/agent/messages';
import { selectWorkerHistory } from '../../../../packages/pet-agent/src/agent/orchestrator/messageViews';
import { createWorkerHistory as native, initialToolkitState } from '../../../../packages/pet-agent/src/subagent/workerHistory';
import { isSubagentGuardStopMessage } from '../../../../packages/pet-agent/src/subagent/guardStop';
import { readMessageToolCallIds } from '../../../../packages/pet-agent/src/utils/messages';
import { xmlTextBlock } from '../../../../packages/pet-agent/src/prompts/xml';
import { isPrivateSummary, shorten, trial, type CarryPolicy, type Trial } from './budget';

export function compactHistory(inherited: BaseMessage[], scope: DelegationMessageScope, policy: Exclude<CarryPolicy, 'plain'>,
  fits: (evidence: BaseMessage[]) => boolean, reserved: Set<string>) {
  if (policy === 'base') return [];
  const history = queryAgentMessages(inherited).workerHistory(scope.lane).select().messages;
  const summary = history.filter(isPrivateSummary).at(-1);
  if (!summary || !fits([summary])) return [];
  if (policy === 'summary') return [summary];

  // The newest batch at the cut was left verbatim. Its first message is
  // earlier than the summary in storage. Append only whole, recent exchanges.
  const start = getAgentMessageMetadata(summary).retainedFrom;
  const index = history.findIndex(m => m.id === start);
  if (typeof start !== 'string' || index < 0) return [summary];
  const tail = toolProtocolSafeMessages(history.slice(index).filter(m =>
    !isPrivateSummary(m) && !isSubagentGuardStopMessage(m) && getAgentMessageMetadata(m).runtimeNotice !== 'subagent_budget'));
  for (const [i, message] of tail.entries()) {
    if (!AIMessage.isInstance(message)) continue;
    const suffix = tail.slice(i);
    if (suffix.some(m => readMessageToolCallIds(m).some(id => reserved.has(id)))) continue;
    if (fits([summary, ...suffix])) return [summary, ...suffix];
  }
  return [summary];
}

// No final model call is guaranteed on interruption. Fold only the results
// since the last complete cut into that previous delegation's text, before
// exposing either the new request or the new delegation to the summarizer.
async function refreshSummary(messages: BaseMessage[], scope: DelegationMessageScope, experiment: Trial, runtime: { signal?: AbortSignal }) {
  const history = queryAgentMessages(messages).workerHistory(scope.lane).select().messages;
  const prior = history.filter(isPrivateSummary).at(-1);
  if (!prior) {
    if (history.length) throw new Error('Missing initial text cut in replay');
    return [];
  }
  const delta = history.slice(history.indexOf(prior) + 1).filter(m =>
    !isSubagentGuardStopMessage(m) && getAgentMessageMetadata(m).runtimeNotice !== 'subagent_budget');
  if (!delta.some(ToolMessage.isInstance)) return [prior];
  const updated = experiment.refreshWorker
    ? await experiment.refreshWorker(prior, delta, runtime.signal)
    : (await shorten(prior, delta, experiment.setupSummary ?? experiment.model, false, 0, runtime,
      { plain: true, summaryPrompt: experiment.summaryPrompt }))?.summary;
  if (!updated) throw new Error('Uncovered results after interruption');
  const content = experiment.brief?.fault === 2 ? experiment.brief.replacement! : updated;
  return [new HumanMessage({ id: prior.id, content, additional_kwargs: prior.additional_kwargs })];
}

export function createWorkerHistory(...[input, fits]: Parameters<typeof native>) {
  const middleware = native(input, fits);
  const experiment = trial.getStore();
  if (!experiment || !middleware) return middleware;
  const { scope, modelHistory, briefing } = input.delegation!;
  const withoutSummaries = (messages: BaseMessage[]) => messages.filter(m => !isPrivateSummary(m));
  // The historical arms choose whether to carry a summary only after checking raw history.
  middleware.beforeAgent = state => ({
    ...initialToolkitState(input.stateSchema),
    includeWorkerHistory: fits([...modelHistory, ...selectWorkerHistory(withoutSummaries(state.messages), scope), briefing]),
  });
  if (!experiment.carry) return middleware;
  const { carry: policy, neutralResultId } = experiment;
  const wrap = middleware.wrapModelCall!;
  // Only change the Worker's rendering of this prior absence of delivery.
  // Keep the Root receipt, tool status and history selection intact.
  const history = neutralResultId ? modelHistory.map(m => m.id === neutralResultId && AIMessage.isInstance(m)
    ? new AIMessage({ id: m.id, additional_kwargs: m.additional_kwargs,
      content: xmlTextBlock('previous_execution', JSON.stringify({ delivery: null, message_id: m.id }), ' role="data"') })
    : m) : modelHistory;
  let fallback: BaseMessage[] | undefined;
  middleware.wrapModelCall = async (request, handler) => {
    if (!fallback && experiment.stage) {
      const record = await stageHistory(request.state.messages, scope, experiment, request.runtime.signal);
      fallback = record ? [record] : [];
      if (record && !request.state.messages.includes(record)) return new Command({ update: { messages: [record] } });
    }
    // Keep all arms' raw-history fit checks identical. Current summaries are
    // already in the budget adapter's view, never inject them a second time.
    const state = { ...request.state, messages: withoutSummaries(request.state.messages) };
    return wrap({ ...request, state, messages: withoutSummaries(request.messages) }, async next => {
      if (policy === 'plain') {
        fallback ??= await refreshSummary(request.state.messages, scope, experiment, request.runtime);
        const start = next.messages.findIndex(m => m.id === briefing.id);
        if (start < 0) throw new Error('Missing current delegation');
        return handler({ ...next, messages: [...history, ...fallback, ...next.messages.slice(start)] });
      }
      if (!fallback) {
        const rawIncluded = next.messages[modelHistory.length]?.id !== briefing.id;
        fallback = rawIncluded ? [] : compactHistory(
          request.state.messages.filter(m => getAgentMessageMetadata(m).delegationId !== scope.delegationId),
          scope, policy, evidence => fits([...modelHistory, ...evidence, briefing]),
          new Set(input.messages.flatMap(readMessageToolCallIds)),
        );
      }
      if (!fallback.length && !neutralResultId) return handler(next);
      return handler({ ...next, messages: [...history, ...fallback, ...next.messages.slice(modelHistory.length)] });
    });
  };
  return middleware;
}
