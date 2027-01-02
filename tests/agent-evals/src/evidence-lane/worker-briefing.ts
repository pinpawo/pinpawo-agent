import assert from 'node:assert/strict';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import type { ProgressRecord } from '../../../../packages/pet-agent/src/agent/messages/evidence';
import { isDelegationBriefingMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation';

// Check the first model input against the batches published by the earlier
// delegation, including duplicate provider IDs and blocked tool results.
export function assertWorkerBriefing(input: BaseMessage[], notes: ProgressRecord[]) {
  const briefing = input.at(-1);
  assert.ok(HumanMessage.isInstance(briefing) && isDelegationBriefingMessage(briefing));
  assert.equal(input.filter(isDelegationBriefingMessage).length, 1);
  const batches = briefing.text.split('<batch>').slice(1);
  assert.equal(batches.length, notes.length);
  for (const [i, { message, results }] of notes.entries()) {
    const batch = batches[i].split('</batch>')[0];
    assert.ok(batch.includes(message.content));
    for (const call of message.tool_calls) {
      assert.ok(batch.includes(`<call id="${call.id}" name="${call.name}">`));
      assert.ok(batch.includes(JSON.stringify(call.args)));
      assert.ok(!input.some(m => AIMessage.isInstance(m) && m.tool_calls?.some(c => c.name === call.name)));
    }
    for (const result of results) {
      assert.ok(batch.includes(`<result id="${result.tool_call_id}"`));
      if (result.status) assert.ok(batch.includes(`status="${result.status}"`));
      assert.ok(batch.includes(result.content), 'The original receipt must be present in full');
      assert.ok(!input.some(m => ToolMessage.isInstance(m) && m.name === result.name));
    }
  }
  return briefing;
}
