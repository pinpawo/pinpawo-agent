import type { BaseMessage } from '@langchain/core/messages';
import { MessagesValue, ReducedValue } from '@langchain/langgraph';
import { getAgentMessageDelegationScope, setAgentMessageDelegationScope, type DelegationMessageScope } from './metadata';

// Use the native merge for chunks, replacements and removals. Stamp new child
// writes here so tool errors, attachments and interrupted reviews share one rule.
export function workerMessages(scope: DelegationMessageScope, injectedIds: ReadonlySet<string | undefined>) {
  return new ReducedValue(MessagesValue.valueSchema, {
    inputSchema: MessagesValue.inputSchema,
    jsonSchemaExtra: MessagesValue.jsonSchemaExtra,
    reducer(previous, update) {
      const merged = MessagesValue.reducer(previous, update);
      const original = new Map(previous.map(message => [message.id, message]));
      for (const [index, message] of merged.entries()) {
        const prior = original.get(message.id);
        // Only injected Root messages and the briefing bypass Worker attribution.
        if (prior === message || injectedIds.has(message.id)) continue;
        // Replacements stay in the delegation that first wrote the message.
        const delegation = prior ? getAgentMessageDelegationScope(prior) : scope;
        if (!delegation) continue;
        // Keep the provider/tool's original instance free of checkpoint metadata.
        const copy: BaseMessage = Object.assign(Object.create(Object.getPrototypeOf(message)), message);
        merged[index] = setAgentMessageDelegationScope(copy, delegation);
      }
      return merged;
    },
  });
}
