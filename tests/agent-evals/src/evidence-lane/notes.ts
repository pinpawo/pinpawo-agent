import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import {
  getAgentMessageMetadata, isSyntheticAgentMessage, queryAgentMessages,
  toolProtocolSafeMessages, type DelegationMessageScope,
} from '../../../../packages/pet-agent/src/agent/messages';
import { readMessageToolCalls } from '../../../../packages/pet-agent/src/utils/messages';
import { batchReceipts, pair, type WorkerProgress } from './publication';

// Only the eval fixtures use shareable, synthetic tool arguments and outputs.
// Associate by receipt instance, since call IDs can repeat in later batches.
export function publishNotes(messages: BaseMessage[], scope: DelegationMessageScope, depth: number) {
  const rows = toolProtocolSafeMessages(queryAgentMessages(messages).delegation(scope).select().messages);
  const byResult = new Map(batchReceipts(rows).map(row => [row.result, row]));
  const recent: WorkerProgress['pairs'] = [];
  const notes: WorkerProgress[] = [];
  for (const row of rows) {
    if (isSyntheticAgentMessage(row) || getAgentMessageMetadata(row).runtimeNotice === 'subagent_budget') continue;
    if (ToolMessage.isInstance(row)) {
      const receipt = byResult.get(row);
      if (depth && receipt && !isSyntheticAgentMessage(rows[receipt.batch])) {
        recent.push(pair(receipt));
        if (recent.length > depth) recent.shift();
      }
    } else if (AIMessage.isInstance(row) && readMessageToolCalls(row).length && row.text.trim()) {
      // The calls on this AI message haven't run yet. Only its public text
      // and earlier results are in scope, never provider reasoning or a final.
      notes.push({ text: row.text, pairs: [...recent] });
    }
  }
  return notes;
}
