import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import {
  getAgentMessageDelegationScope, queryAgentMessages, toolProtocolSafeMessages,
} from '../../../../packages/pet-agent/src/agent/messages';

export type Arm = 'A' | 'B' | 'C' | 'D';

// Only the current model-visible view. Never reopen a child's state or promote
// summary text, a delegated result, or an unreturned call to a tool receipt.
export function candidates(messages: BaseMessage[], current: string, lane: `capability:${string}`) {
  const rows = toolProtocolSafeMessages(queryAgentMessages(messages).workerHistory(lane).select().messages);
  let index = 0;
  return rows.flatMap((m, i) => {
    if (!AIMessage.isInstance(m)) return [];
    const owner = getAgentMessageDelegationScope(m);
    if (!owner) return [];
    const results = new Map<string, ToolMessage>();
    for (let j = i + 1; j < rows.length; j++) {
      const result = rows[j];
      if (!ToolMessage.isInstance(result)) break;
      const other = getAgentMessageDelegationScope(result);
      if (other?.delegationId === owner.delegationId && other.runId === owner.runId) {
        results.set(result.tool_call_id, result);
      }
    }
    return (m.tool_calls ?? []).flatMap(call => {
      const reply = call.id && results.get(call.id);
      if (!reply || (reply.name && reply.name !== call.name) || call.name === 'runtime_budget_status') return [];
      const text = reply.text;
      return [{ ref: ++index, period: owner.delegationId === current ? 'current' : 'previous',
        delegationId: owner.delegationId, tool: call.name, args: call.args, status: reply.status,
        output: text.length > 512 ? text.slice(0, 192) + '\n[…truncated…]\n' + text.slice(-320) : text }];
    });
  });
}
export type Receipt = ReturnType<typeof candidates>[number];

const refs = z.object({ references: z.array(z.number().int().positive()) }).strict();
const publish = tool(() => '', {
  name: 'publish_evidence',
  description: 'Attach selected existing execution receipts to this delivery by their local reference numbers.',
  schema: refs,
});

export function resolveSelection(rows: Receipt[], reply: AIMessage) {
  const selected = new Set<number>();
  let invalid = reply.invalid_tool_calls?.length ?? 0;
  for (const call of reply.tool_calls ?? []) {
    const parsed = refs.safeParse(call.args);
    if (call.name !== publish.name || !parsed.success) { invalid++; continue; }
    for (const ref of parsed.data.references) {
      if (!rows.some(r => r.ref === ref)) invalid++;
      else selected.add(ref);
    }
  }
  return { selected: rows.filter(r => selected.has(r.ref)), invalid };
}

// A separate optional publication decision isolates selection from drafting.
// Reuse exactly the Worker request and its draft. The menu contains references,
// never relevance labels, the scoring key or anything learned after the cutoff.
export async function choose(model: BaseChatModel, messages: BaseMessage[], draft: string, rows: Receipt[]) {
  if (!rows.length) return { selected: [], invalid: 0 };
  const menu = rows.map(({ ref, period, tool, args }) => ({ ref, period, tool, args }));
  const response = await model.bindTools!([publish]).invoke([
    ...messages, new AIMessage(draft), new HumanMessage(
      '交付前，可用 publish_evidence 随附对这份结果有价值的执行凭据。是否附、附哪些由你决定。无需随附时直接回答即可。\n'
      + JSON.stringify(menu)),
  ], { metadata: { evalWorkerHandoff: true }, signal: AbortSignal.timeout(180_000) });
  if (!AIMessage.isInstance(response)) throw new Error('Expected a Worker decision');
  return resolveSelection(rows, response);
}
