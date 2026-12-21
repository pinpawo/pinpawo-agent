import { randomUUID } from 'node:crypto';
import { HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { getAgentMessageMetadata, queryAgentMessages, setAgentMessageMetadata, type DelegationMessageScope }
  from '../../../../packages/pet-agent/src/agent/messages';
import { isDelegationBriefingMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing';
import { isSubagentGuardStopMessage } from '../../../../packages/pet-agent/src/subagent/guardStop';
import { isPrivateSummary, type Trial } from './budget';
import { scopeMarker } from './timing';

// Invoked only when a new delegation opens the same native child graph.
// Summarize the prior Worker's own input and results, with no access to the
// Supervisor's latest decision, fixture ledger or current briefing.
export async function stageHistory(messages: BaseMessage[], scope: DelegationMessageScope, trial: Trial,
  signal?: AbortSignal) {
  const history = queryAgentMessages(messages).workerHistory(scope.lane).select().messages
    .filter(m => getAgentMessageMetadata(m).delegationId !== scope.delegationId);
  const latest = history.filter(isPrivateSummary).at(-1);
  const delta = history.slice(latest ? history.indexOf(latest) + 1 : 0)
    .filter(m => !isSubagentGuardStopMessage(m) && getAgentMessageMetadata(m).runtimeNotice !== 'subagent_budget');
  const tool = delta.find(ToolMessage.isInstance);
  if (!tool) return latest;
  const id = getAgentMessageMetadata(tool).delegationId;
  if (typeof id !== 'string') throw new Error('Missing prior delegation ID');
  const previous = messages.find(m => isDelegationBriefingMessage(m) && getAgentMessageMetadata(m).delegationId === id);
  if (!previous) throw new Error('Missing prior delegation briefing');
  const local = latest?.additional_kwargs.evalStageOrigin === undefined &&
    latest && getAgentMessageMetadata(latest).delegationId === id;
  const input = latest && local ? [previous, scopeMarker(), latest, ...delta] :
    [...(latest ? [new HumanMessage('此前委派的工作摘要'), latest, new HumanMessage('本次委派从这里开始')] : []),
      previous, ...delta];
  const result = await trial.model.invoke([...input, new HumanMessage(trial.summaryPrompt!)],
    { metadata: { lc_source: 'summarization' }, signal });
  trial.stage!.compacted.push(id);
  return result.text.trim() ? setAgentMessageMetadata(new HumanMessage({
    id: randomUUID(), content: result.text.trim(), additional_kwargs: { evalStageOrigin: id },
  }),
    { synthetic: true, source: 'worker_summary' }) : latest;
}
