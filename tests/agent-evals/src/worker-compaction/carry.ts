// Loaded only by the disposable eval process. The child graph, not a side
// cache or a ledger of receipts, owns all messages supplied to this query.
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { stageHistory } from './stage-history';
import {
  getAgentMessageMetadata, queryAgentMessages, setAgentMessageDelegationScope, toolProtocolSafeMessages,
  type DelegationMessageScope,
} from '../../../../packages/pet-agent/src/agent/messages';
import { isDelegationBriefingMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing';
import { selectWorkerHistory } from '../../../../packages/pet-agent/src/agent/orchestrator/messageViews';
import { prepareWorkerMessages as native } from '../../../../packages/pet-agent/src/subagent/workerHistory';
import { isSubagentGuardStopMessage } from '../../../../packages/pet-agent/src/subagent/guardStop';
import { readMessageToolCallIds } from '../../../../packages/pet-agent/src/utils/messages';
import { xmlTextBlock } from '../../../../packages/pet-agent/src/prompts/xml';
import { isPrivateSummary, shorten, trial, type CarryPolicy, type Trial } from './budget';

export { initialToolkitState } from '../../../../packages/pet-agent/src/subagent/workerHistory';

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

export async function prepareWorkerMessages(...[input, previous, fits]: Parameters<typeof native>) {
  const experiment = trial.getStore();
  if (!experiment) return native(input, previous, fits);
  const { scope, modelHistory, briefing } = input.delegation!;
  const { carry: policy, neutralResultId } = experiment;
  const signal = input.signal ?? input.runnableConfig?.signal;
  // Only change the Worker's rendering of this prior absence of delivery.
  // Keep the Root receipt, tool status and history selection intact.
  const history = neutralResultId ? modelHistory.map(m => m.id === neutralResultId && AIMessage.isInstance(m)
    ? new AIMessage({ id: m.id, additional_kwargs: m.additional_kwargs,
      content: xmlTextBlock('previous_execution', JSON.stringify({ delivery: null, message_id: m.id }), ' role="data"') })
    : m) : modelHistory;
  // Historical arms compare the same raw view before falling back to their own cut.
  const accepts = (evidence: BaseMessage[]) => fits([...modelHistory, ...evidence, briefing]);
  let chosen: BaseMessage[];
  if (experiment.stage) {
    const record = await stageHistory(previous, scope, experiment, signal);
    if (record && !previous.includes(record)) setAgentMessageDelegationScope(record, scope);
    chosen = record ? [record] : [];
  } else if (policy === 'plain') {
    chosen = await refreshSummary(previous, scope, experiment, { signal });
  } else {
    const raw = selectWorkerHistory(previous.filter(m => !isPrivateSummary(m)), scope.lane);
    chosen = accepts(raw) ? raw : compactHistory(previous, scope, policy ?? 'base', accepts,
      new Set(input.messages.flatMap(readMessageToolCallIds)));
  }
  const selected = new Set(chosen.map(m => m.id));
  const deferred = previous.filter(m => isDelegationBriefingMessage(m)
    || (getAgentMessageMetadata(m).lane === scope.lane && !selected.has(m.id)));
  return { messages: [...history, ...chosen, briefing], deferred };
}
