import { ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { readInvocationOutput } from '../../../subagent/guardStop';
import {
  EVIDENCE_LANE, getAgentMessageDelegationId, getAgentMessageLane,
  getAgentMessageMetadata, getAgentMessageRunId,
} from '../../messages';
import type { MainExecution } from '../../messages/evidence';
import { readCapabilityExecutionRecord } from '../executionMessages';
import type { RunSupervisorInput } from '../runSupervisor/runner';

// The phase already chose the runs to replay. A Worker can publish a complete
// batch without returning any final text or having a matching item on today's list.
export function supervisorEvidence(input: RunSupervisorInput, directReadRunIds: ReadonlySet<string>) {
  return (message: BaseMessage) => {
    const { threadId, capability } = getAgentMessageMetadata(message);
    const runId = getAgentMessageRunId(message);
    return !!runId && directReadRunIds.has(runId) && input.threadId !== undefined && threadId === input.threadId
      && typeof capability === 'string' && input.catalog.capabilityNames.includes(capability);
  };
}

// Use the same phase boundary for summary references and the history tool.
export function supervisorHistory(executions: readonly MainExecution[], directReadRunIds: ReadonlySet<string>) {
  return executions.filter(({ metadata }) =>
    typeof metadata.runId === 'string' && !directReadRunIds.has(metadata.runId));
}

// Keep the native main pair and its message identity. Elide the report only
// from this view, and only when the original Worker text is also in the view.
export function supervisorReceipts(messages: BaseMessage[]) {
  const reports = new Map<string, string>();
  for (const message of messages) {
    if (getAgentMessageLane(message) !== EVIDENCE_LANE) continue;
    const id = getAgentMessageDelegationId(message);
    const text = readInvocationOutput(message);
    if (id && text) reports.set(id, text);
  }
  return messages.map(message => {
    if (!ToolMessage.isInstance(message) || getAgentMessageLane(message)) return message;
    const record = readCapabilityExecutionRecord(message);
    if (record?.kind !== 'executed') return message;
    const { delivery, ...receipt } = record.result;
    if (delivery && reports.get(record.execution.delegationId) !== delivery.text) return message;
    return new ToolMessage({ ...message, content: JSON.stringify({ ...receipt, message_id: message.id }) });
  });
}
