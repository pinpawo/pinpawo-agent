import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import {
  delegationMessageScopesEqual, getAgentMessageMetadata, queryAgentMessages, type DelegationMessageScope,
} from '../../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutionRecord } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';

export type ProgressArm = 'A' | 'B' | 'C' | 'D';
const record = 'record_progress';

export const progressTool = tool(({ text }) => ['Recorded.', { note: text }], {
  name: record,
  description: 'Optionally record a brief finding or interim conclusion to share with this delivery.',
  schema: z.object({ text: z.string().trim().min(1) }).strict(),
  responseFormat: 'content_and_artifact',
});

export function workerProgress(messages: readonly BaseMessage[], scope: DelegationMessageScope, arm: ProgressArm): string[] {
  if (arm === 'A') return [];
  return queryAgentMessages(messages).delegation(scope).select().messages.flatMap(message => {
    if (getAgentMessageMetadata(message).runtimeNotice === 'subagent_budget') return [];
    if (arm === 'D') {
      if (!ToolMessage.isInstance(message) || message.name !== record || message.status === 'error') return [];
      const note = message.artifact?.note;
      return typeof note === 'string' && note.trim() ? [note.trim()] : [];
    }
    // Only ordinary assistant text accompanying an action. No reasoning
    // blocks, tool arguments, results, or response without tool calls.
    if (!AIMessage.isInstance(message) || !message.tool_calls?.length) return [];
    const note = message.text.trim();
    return note ? [note] : [];
  });
}

export function withWorkerProgress(message: ToolMessage, notes: readonly string[]): ToolMessage {
  if (!notes.length) return message;
  const content = JSON.stringify({
    ...JSON.parse(message.text), worker_progress: { source: 'worker_self_report', notes },
  });
  return new ToolMessage({ ...message, content });
}

type View = { scope: DelegationMessageScope; messages: readonly BaseMessage[] };

export function projectProgress(selected: BaseMessage[], views: View[], arm: ProgressArm) {
  if (!views.length) return selected;
  return selected.map(message => {
    // A rejected mixed batch can also contain a delegate_capability
    // ToolMessage. Such control feedback has no execution artifact.
    if (!ToolMessage.isInstance(message) || !getAgentMessageMetadata(message).delegationId) return message;
    const receipt = readCapabilityExecutionRecord(message);
    const scope = receipt?.kind === 'executed' && receipt.result.delivery?.scope;
    if (!scope) return message;
    const view = views.find(v => delegationMessageScopesEqual(v.scope, scope));
    return view ? withWorkerProgress(message, workerProgress(view.messages, scope, arm)) : message;
  });
}
