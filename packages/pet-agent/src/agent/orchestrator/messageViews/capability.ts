import { HumanMessage, type BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { isSubagentGuardStopMessage } from '../../../subagent/guardStop';
import {
  getAgentMessageMetadata, isMainConversationMessage, queryAgentMessages, setAgentMessageMetadata, type DelegationMessageScope,
} from '../../messages';
import type { CapabilityExecutionInput } from '../capabilityExecution/types';
import { materializeDelegation } from '../delegation';
import { selectMessageView } from './selection';

export function selectCapabilityMessages(
  { history, delegation }: Pick<CapabilityExecutionInput, 'history' | 'delegation'>,
  config?: RunnableConfig,
) {
  const briefing = materializeDelegation(delegation, `briefing:${delegation.id}`);
  setAgentMessageMetadata(briefing, { runId: delegation.runId, delegationId: delegation.id });
  const selection = queryAgentMessages(history).main().goals('all').select();
  if (selection.messages.some(message => !message.id?.trim())) {
    throw new Error('Capability history messages must have stable IDs before execution.');
  }
  // Keep this run's native dispatches. Prior results are evidence for the
  // Worker model, while Toolkit state and call ID reservations use the originals.
  const view = selectMessageView(selection, {
    location: 'capability.input_messages',
    runId: delegation.runId,
    nativeRunIds: new Set([delegation.runId]),
  }, config);
  return { ...view, canonicalMessages: selection.messages.filter(isMainConversationMessage), briefing };
}

export function isWorkerSummary(message: BaseMessage) {
  const metadata = getAgentMessageMetadata(message);
  return HumanMessage.isInstance(message) && metadata.synthetic === true
    && metadata.source === 'worker_summary' && Boolean(message.text.trim());
}

/** Only the work item's own child checkpoint can supply these messages. */
export function selectWorkerHistory(inherited: readonly BaseMessage[], scope: DelegationMessageScope) {
  const history = queryAgentMessages(inherited).workerHistory(scope.lane).select().messages;
  // A summary covers the prefix before it. Later tool results, including
  // those written before an interruption, are still first-hand evidence.
  let start = history.length - 1;
  while (start > 0 && !isWorkerSummary(history[start])) start--;
  return history.slice(start).filter(message => !isSubagentGuardStopMessage(message)
    && getAgentMessageMetadata(message).runtimeNotice !== 'subagent_budget');
}

export function selectWorkerMessages(
  inherited: readonly BaseMessage[], added: readonly BaseMessage[], scope: DelegationMessageScope,
) {
  return {
    priorEvidence: selectWorkerHistory(inherited, scope),
    current: queryAgentMessages(added).delegation(scope).select().messages,
  };
}
