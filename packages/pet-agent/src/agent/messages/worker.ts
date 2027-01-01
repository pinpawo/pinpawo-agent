import type { BaseMessage } from '@langchain/core/messages';
import { MessagesValue, ReducedValue } from '@langchain/langgraph';
import { getAgentMessageDelegationScope, setAgentMessageDelegationScope, type DelegationMessageScope } from './metadata';

// Use the native merge for chunks, replacements and removals. Stamp new child
// writes here so tool errors, attachments and interrupted reviews share one rule.
export function workerMessages(scope: DelegationMessageScope) {
  return new ReducedValue(MessagesValue.valueSchema, {
    inputSchema: MessagesValue.inputSchema,
    jsonSchemaExtra: MessagesValue.jsonSchemaExtra,
    reducer(previous, update) {
      const merged = MessagesValue.reducer(previous, update);
      const original = new Map(previous.map(message => [message.id, message]));
      for (const [index, message] of merged.entries()) {
        const prior = original.get(message.id);
        if (prior === message) continue;
        // Overwrite initializes the branch outside this reducer. Replacements
        // retain their original owner, including no owner for Root and briefing.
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
