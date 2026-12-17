import type { RunnableConfig } from '@langchain/core/runnables';
import { queryAgentMessages, setAgentMessageMetadata } from '../../messages';
import type { CapabilityExecutionInput } from '../capabilityExecution/types';
import { materializeDelegation } from '../delegation';
import { selectMessageView } from './selection';

export function selectCapabilityMessages(
  { history, delegation }: Pick<CapabilityExecutionInput, 'history' | 'delegation'>,
  config?: RunnableConfig,
) {
  const briefing = materializeDelegation(delegation, `briefing:${delegation.id}`);
  setAgentMessageMetadata(briefing, { runId: delegation.runId, delegationId: delegation.id });
  const selection = queryAgentMessages(history).main().select();
  if (selection.messages.some(message => !message.id?.trim())) {
    throw new Error('Capability history messages must have stable IDs before execution.');
  }
  // Keep this run's native dispatches. Prior results are evidence for the
  // Worker model, while Toolkit state and call ID reservations use the originals.
  const view = selectMessageView(selection, {
    location: 'capability.input_messages',
    nativeRunIds: new Set([delegation.runId]),
  }, config);
  return { ...view, canonicalMessages: selection.messages, briefing };
}
