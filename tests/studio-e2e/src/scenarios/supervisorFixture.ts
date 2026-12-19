import assert from 'node:assert/strict';

type Message = {
  role: string;
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
};

/** Follow a single synthetic task through the wire protocol, using only its own receipt. */
export function singleTaskFixture(
  messages: Message[], text: (content: unknown) => string, objective: string, briefing: string,
) {
  const calls = messages.flatMap(message => message.tool_calls ?? []).reverse();
  const receipts = new Map(messages.filter(message => message.role === 'tool').map(message => [message.tool_call_id, message]));
  const update = calls.find(call => call.function.name === 'update_plan');
  const task = { capability: 'general', objective };
  const items = update && JSON.parse(text(receipts.get(update.id)?.content)).items;
  if (!items || items[0]?.objective !== objective) return { name: 'update_plan', args: { add: [task] } };

  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(item.capability, task.capability);
  const execution = calls.find(call => call.function.name === 'delegate_capability'
    && JSON.parse(call.function.arguments).item === item.id);
  if (!execution) return { name: 'delegate_capability', args: { item: item.id, briefing } };
  assert.ok(receipts.has(execution.id));
  if (item.status === 'pending') return { name: 'update_plan', args: { complete: [item.id] } };
  assert.equal(item.status, 'completed');
}
