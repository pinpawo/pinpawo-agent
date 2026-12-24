import { ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command, ReducedValue, StateSchema } from '@langchain/langgraph';
import { z } from 'zod';
import { z as stateZod } from 'zod/v4';
import type { DelegationMessageScope } from '../../../../packages/pet-agent/src/agent/messages';
import { defineToolkit } from '../../../../packages/pet-agent/src/types/toolkit';
import { pair, publicationTool, receipts, sources, type Capture } from './publication';

type Snapshot = { delegationId: string; id: string; pair: ReturnType<typeof pair> };

// Only the most recently collecting delegation owns a batch. Concurrent
// selections merge by result message ID, never by provider call ID.
const stateSchema = new StateSchema({
  collectedEvidence: new ReducedValue<Snapshot[], Snapshot[]>(
    stateZod.array(stateZod.custom<Snapshot>()).default([]) as never, {
      reducer(current, next) {
        if (!next.length) return current;
        const saved = current.filter(row => row.delegationId === next[0].delegationId);
        const seen = new Set(saved.map(row => row.id));
        return [...saved, ...next.filter(row => !seen.has(row.id))];
      },
    }),
});

function recentResults(scope: DelegationMessageScope, capture: Capture) {
  return tool(({ positions }, runtime: ToolRuntime<{ messages: BaseMessage[] }>) => {
    const records = receipts(runtime.state.messages, scope).filter(row => sources.has(row.call.name));
    const last = records.at(-1)?.batch;
    const batch = records.filter(row => row.batch === last);
    const selected = batch.filter((_, i) => !positions || positions.includes(i + 1));
    return capture(selected, new ToolMessage({
      name: 'collect_evidence', tool_call_id: runtime.toolCallId!,
      content: JSON.stringify({ selected: selected.length, available: batch.length }),
    }));
  }, {
    name: 'collect_evidence',
    description: 'Save useful results from the most recently completed tool batch as evidence for this delivery. Does not rerun work.',
    schema: z.object({
      positions: z.array(z.number().int().positive()).optional()
        .describe('One-based positions within that batch. Omit to save the whole batch.'),
    }).strict(),
  });
}

export function collection(scope: DelegationMessageScope, recent: boolean) {
  const capture: Capture = (rows, message) => new Command({ update: {
    collectedEvidence: rows.map(row => ({
      delegationId: scope.delegationId, id: row.id, pair: structuredClone(pair(row)),
    })),
    messages: [message],
  } });
  const select = recent ? recentResults(scope, capture) : publicationTool(scope, capture);
  return defineToolkit({
    name: 'evidence', description: 'Collect evidence for the current delegation.',
    stateSchema, tools: [{ tool: select }],
  });
}

// Read only this private field. The original messages are not needed here.
export function collected(state: { collectedEvidence?: Snapshot[] }, scope: DelegationMessageScope) {
  return (state.collectedEvidence ?? []).filter(row => row.delegationId === scope.delegationId).map(row => row.pair);
}
