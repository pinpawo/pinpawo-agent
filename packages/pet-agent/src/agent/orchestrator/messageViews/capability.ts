import type { BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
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

/** Only the work item's own child checkpoint can supply these messages. */
export function selectWorkerMessages(
  inherited: readonly BaseMessage[], added: readonly BaseMessage[], scope: DelegationMessageScope,
) {
  // An earlier attempt may belong to another run. Budget notices apply only
  // to the attempt that generated them, even when other evidence is reusable.
  const history = queryAgentMessages(inherited).workerHistory(scope.lane).select().messages;
  return {
    priorEvidence: history.filter(message => getAgentMessageMetadata(message).runtimeNotice !== 'subagent_budget'),
    current: queryAgentMessages(added).delegation(scope).select().messages,
  };
}
