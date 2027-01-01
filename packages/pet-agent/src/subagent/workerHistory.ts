import type { BaseMessage } from '@langchain/core/messages';
import { DeltaValue, Overwrite, ReducedValue, type AnyStateSchema } from '@langchain/langgraph';
import { createMiddleware } from 'langchain';
import { z } from 'zod';
import { queryAgentMessages } from '../agent/messages';
import { isWorkerHistoryNote, selectWorkerHistory } from '../agent/orchestrator/messageViews';
import type { SubagentRunInput } from '../types/subagent';
import { summarizeWorkerHistory } from './workerSummary';

// A fresh delegation shares messages with the work item, but starts with each
// Toolkit's own defaults. Appending an empty array would keep the old results.
export function initialToolkitState(schema?: AnyStateSchema) {
  // Let StateSchema validate undefined once, applying defaults and transforms.
  return Object.fromEntries(Object.entries(schema?.fields ?? {}).map(([key, field]) => [
    key, ReducedValue.isInstance(field) || DeltaValue.isInstance(field) ? new Overwrite(undefined) : undefined,
  ]));
}

export function createWorkerHistory(input: SubagentRunInput, fitsModelInput: (messages: BaseMessage[]) => boolean) {
  if (!input.delegation) return;
  const { scope, modelHistory, briefing } = input.delegation;
  const withHistory = (history: BaseMessage[]) => [...modelHistory, ...history, briefing];
  const fits = (history: BaseMessage[]) => fitsModelInput(withHistory(history));

  return createMiddleware({
    name: 'WorkerHistory',
    stateSchema: z.object({ includeWorkerHistory: z.boolean().optional() }),
    // LangGraph skips this hook on review resume, preserving both the original
    // context decision and any Toolkit writes made before the interrupt.
    beforeAgent: async (state, runtime) => {
      const initial = initialToolkitState(input.stateSchema);
      const history = selectWorkerHistory(state.messages, scope);
      if (!history.length || fits(history)) return { ...initial, includeWorkerHistory: true };
      if (!fits([]) || (history.length === 1 && isWorkerHistoryNote(history[0]))) {
        return { ...initial, includeWorkerHistory: false };
      }
      const summary = await summarizeWorkerHistory(input, history, state.messages, fits, runtime.signal);
      return { ...initial, messages: [summary], includeWorkerHistory: fits([summary]) };
    },
    wrapModelCall: (request, handler) => {
      const history = request.state.includeWorkerHistory ? selectWorkerHistory(request.state.messages, scope) : [];
      const current = queryAgentMessages(request.messages).delegation(scope).select().messages;
      // A summary written by this delegation is background, before its briefing.
      return handler({ ...request, messages: withHistory(history).concat(current.filter(m => !isWorkerHistoryNote(m))) });
    },
  });
}
