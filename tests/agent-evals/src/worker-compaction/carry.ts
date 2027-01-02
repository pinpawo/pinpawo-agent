// Historical replay only. Its input comes from earlier Worker messages in this
// trial, never the fixture's answer key, ledger, or a production checkpoint.
import { recordedLane } from './history';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { stageHistory } from './stage-history';
import {
  getAgentMessageMetadata, setAgentMessageDelegationScope, toolProtocolSafeMessages,
  type DelegationMessageScope,
} from '../../../../packages/pet-agent/src/agent/messages';
import { isDelegationBriefingMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing';
import { countTokensApproximately } from 'langchain';
import { composeSystemPrompt } from '../../../../packages/pet-agent/src/prompts/systemPrompt';
import { SUBAGENT_GOVERNING_PROMPT } from './worker-baseline';
import { createCapabilityExecutor as execute } from '../../../../packages/pet-agent/src/agent/orchestrator/capabilityExecution';
import { createSubagent } from '../../../../packages/pet-agent/src/subagent/createSubagent';
import type { SubagentRunInput } from '../../../../packages/pet-agent/src/types/subagent';
import { isSubagentGuardStopMessage } from '../../../../packages/pet-agent/src/subagent/guardStop';
import { readMessageToolCallIds } from '../../../../packages/pet-agent/src/utils/messages';
import { xmlTextBlock } from '../../../../packages/pet-agent/src/prompts/xml';
import { isPrivateSummary, shorten, trial, type CarryPolicy, type Trial } from './budget';

export function compactHistory(inherited: BaseMessage[], scope: DelegationMessageScope, policy: Exclude<CarryPolicy, 'plain'>,
  fits: (evidence: BaseMessage[]) => boolean, reserved: Set<string>) {
  if (policy === 'base') return [];
  const history = recordedLane(inherited, scope.lane);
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
  const history = recordedLane(messages, scope.lane);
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

async function replayHistory(input: SubagentRunInput, previous: BaseMessage[], experiment: Trial) {
  const { scope, modelHistory } = input.delegation!;
  const briefing = input.messages.at(-1)!;
  if (!HumanMessage.isInstance(briefing) || !isDelegationBriefingMessage(briefing)) {
    throw new Error('Missing canonical briefing for replay');
  }
  const { carry: policy, neutralResultId } = experiment;
  const signal = input.signal ?? input.runnableConfig?.signal;
  // Only change the Worker's rendering of this prior absence of delivery.
  // Keep the Root receipt, tool status and history selection intact.
  const history = neutralResultId ? modelHistory.map(m => m.id === neutralResultId && AIMessage.isInstance(m)
    ? new AIMessage({ id: m.id, additional_kwargs: m.additional_kwargs,
      content: xmlTextBlock('previous_execution', JSON.stringify({ delivery: null, message_id: m.id }), ' role="data"') })
    : m) : modelHistory;
  // Historical arms compare the same raw view before falling back to their own cut.
  // Reproduce the historical 85% pressure setting. The real middleware still
  // checks the fully composed request before any model call.
  const prompt = composeSystemPrompt(new SystemMessage(SUBAGENT_GOVERNING_PROMPT), input.runtimeContext, input.promptSections);
  const limit = (input.contextWindowTokens ?? Infinity) * 0.85 - (input.generationReserveTokens ?? 0);
  const accepts = (evidence: BaseMessage[]) =>
    countTokensApproximately([prompt, ...modelHistory, ...evidence, briefing], input.tools) < limit;
  let chosen: BaseMessage[];
  if (experiment.stage) {
    const record = await stageHistory(previous, scope, experiment, signal);
    if (record && !previous.includes(record)) setAgentMessageDelegationScope(record, scope);
    chosen = record ? [record] : [];
  } else if (policy === 'plain') {
    chosen = await refreshSummary(previous, scope, experiment, { signal });
  } else {
    const raw = recordedLane(previous, scope.lane).filter(m =>
      !isPrivateSummary(m) && !isSubagentGuardStopMessage(m) && getAgentMessageMetadata(m).runtimeNotice !== 'subagent_budget');
    chosen = accepts(raw) ? raw : compactHistory(previous, scope, policy ?? 'base', accepts,
      new Set(input.messages.flatMap(readMessageToolCallIds)));
  }
  return { scope, modelHistory: [...history, ...chosen], briefing };
}

// The real graph runs a fresh Worker each time. Inject the archived experiment's
// view through the existing eval seam, scoped to one trial and its work items.
export const createCapabilityExecutor: typeof execute = options => (work, context) => {
  const experiment = trial.getStore();
  const item = work.delegation.workItemId;
  if (!experiment || !item) return execute(options)(work, context);
  const transcripts = experiment.transcripts ??= new Map<string, BaseMessage[]>();
  return execute({
    ...options,
    async runSubagent(input) {
      const delegation = await replayHistory(input, transcripts.get(item) ?? [], experiment);
      const result = await createSubagent({ ...input, delegation });
      transcripts.set(item, result.messages);
      return result;
    },
  })(work, context);
};
