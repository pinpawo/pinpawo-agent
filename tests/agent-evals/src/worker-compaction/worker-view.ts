import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { getAgentMessageDelegationId, getAgentMessageMetadata, toolProtocolSafeMessages }
  from '../../../../packages/pet-agent/src/agent/messages';
import { isDelegationBriefingMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing';
import { renderExecutionHistory } from '../../../../packages/pet-agent/src/agent/orchestrator/messageViews/executionHistory';
import { SUBAGENT_GOVERNING_PROMPT } from '../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt';

export const arms = ['A', 'B', 'C', 'D'] as const;
export type ViewArm = typeof arms[number] | 'D-results';
export const viewArm = new AsyncLocalStorage<ViewArm>();
export const minimal = 'Complete the task and report the result accurately.';
export const shortRole = (arm: ViewArm) => arm !== 'A' && arm !== 'C';

/** Only hide the private copy when the same delivery is already in the public view. */
function publicDeliveries(messages: BaseMessage[], canonical: BaseMessage[]) {
  const visibleIds = new Set(messages.flatMap(m => m.id ? [m.id] : []));
  const deliveries = new Map<string, string>();
  for (const m of canonical) {
    if (!ToolMessage.isInstance(m) || m.name !== 'delegate_capability' || !m.id || !visibleIds.has(m.id)) continue;
    const delivery = JSON.parse(m.text).delivery;
    if (delivery) deliveries.set(delivery.scope.delegationId, delivery.text);
  }
  return deliveries;
}

/** Apply before the budget check and again for rendering. Never change the stored state. */
export function historyView(messages: BaseMessage[], arm: ViewArm, canonical = messages) {
  if (arm === 'A' || arm === 'B') return messages;
  const boundary = messages.findIndex(isDelegationBriefingMessage);
  assert.ok(boundary >= 0, 'Missing current Worker assignment');
  const previous = messages.slice(0, boundary);
  const published = publicDeliveries(previous, canonical);
  const visible = previous.filter(m => {
    const owner = getAgentMessageDelegationId(m);
    return !(owner && AIMessage.isInstance(m) && !m.tool_calls?.length && published.get(owner) === m.text);
  }).map((m, index, all) => {
    if (getAgentMessageMetadata(m).source !== 'worker_summary') return m;
    const later = index + 1 < all.length ? '\n\nRecords after that summary follow.' : '';
    return new HumanMessage({ id: m.id, additional_kwargs: m.additional_kwargs,
      content: 'Earlier snapshot at the time of summarization.\n' + m.text + later });
  });
  // Extra diagnostic only. Keep public outcomes but omit old dispatch arguments.
  if (arm === 'D-results') {
    // Root's in-flight dispatch is still pending here. Use the same protocol
    // filter as the native model boundary, and never silently drop a receipt.
    const projection = renderExecutionHistory(toolProtocolSafeMessages(visible));
    assert.equal(projection.unpaired.length, 0, 'Historical dispatch lost its result');
    assert.deepEqual(projection.projected.map(p => p.receipt.id),
      visible.filter(m => ToolMessage.isInstance(m) && m.name === 'delegate_capability').map(m => m.id));
    return [...projection.messages, ...messages.slice(boundary)];
  }
  return [...visible, ...messages.slice(boundary)];
}

export function replayView(messages: BaseMessage[], arm: ViewArm) {
  const [role, ...rest] = messages;
  assert.ok(SystemMessage.isInstance(role) && role.text.startsWith(SUBAGENT_GOVERNING_PROMPT),
    'Replay requires the captured production role');
  const system = shortRole(arm) ? new SystemMessage({ id: role.id,
    content: minimal + role.text.slice(SUBAGENT_GOVERNING_PROMPT.length) }) : role;
  return [system, ...historyView(rest, arm)];
}
