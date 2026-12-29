import { ToolMessage, type AIMessage } from '@langchain/core/messages';
import { ToolInputParsingException } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { createMiddleware, ToolInvocationError } from 'langchain';
import { createWorkQueue, type WorkQueue } from '../../workQueue/queue';
import { supervisorAgentStateSchema } from './state';
import { delegateCapabilitySchema, isSupervisorControlTool } from './protocol';
import type { RunSupervisorInput } from './runner';
import type { CapabilityDisclosureState } from './capabilityDisclosure';
import { delegationHandoff } from './tools/delegateCapabilityTool';

function batchError(calls: NonNullable<AIMessage['tool_calls']>, input: RunSupervisorInput, queue: WorkQueue) {
  if (!calls.every(call => call.name === 'delegate_capability')) {
    return 'Call update_plan separately and wait for its result. Only independent delegations can be dispatched together.';
  }
  const remaining = input.delegationBudgetReached ? 0 : input.remainingDelegations;
  if (remaining !== undefined && calls.length > remaining) {
    return `Only ${remaining} delegations remain in this run. Use the available results or send fewer calls.`;
  }
  const selected = new Set<string>();
  for (const call of calls) {
    const args = delegateCapabilitySchema.safeParse(call.args);
    if (!args.success) return 'Use a pending item ID and an optional briefing for each delegation.';
    const item = queue.get(args.data.item);
    if (item?.status !== 'pending') return `No pending item with ID ${args.data.item}. Check list_work.`;
    if (selected.has(item.id)) return `Delegate ${item.id} only once in a batch.`;
    if (!input.catalog.capabilityNames.includes(item.capability)) return `Update ${item.id} to use an available capability.`;
    selected.add(item.id);
  }
}

export function createSupervisorControlValidationMiddleware(
  input: RunSupervisorInput, messageCount: number, checkDisclosure: (state: CapabilityDisclosureState) => void,
) {
  return createMiddleware({
    name: 'SupervisorControlValidation',
    stateSchema: supervisorAgentStateSchema,
    // Intercept the complete, ID-normalized response before LangChain fans out
    // tool calls. One parent command owns the queue snapshot and native request.
    wrapModelCall: async (request, handler) => {
      checkDisclosure(request.state);
      const response = await handler(request);
      const calls = response.tool_calls ?? [];
      let rejection: string | undefined;
      if (calls.some(call => isSupervisorControlTool(call.name))) {
        if (response.invalid_tool_calls?.length) rejection = 'Correct the malformed tool calls and retry.';
        else if (calls.length > 1) {
          rejection = batchError(calls, input, createWorkQueue(request.state.workQueue));
          if (!rejection) return delegationHandoff(input, request.state.workQueue,
            [...request.state.messages.slice(messageCount), response], request.state.disclosedCapabilityNames, null);
        }
      }
      // LangChain saves this update with the response, before tools run or resume.
      if (rejection || request.state.batchRejection) return new Command({ update: { batchRejection: rejection ?? null } });
      return response;
    },
    wrapToolCall: async (request, handler) => {
      checkDisclosure(request.state);
      if (request.state.batchRejection) {
        return new ToolMessage({ name: request.toolCall.name, tool_call_id: request.toolCall.id!, status: 'error',
          content: `None of this batch was executed. ${request.state.batchRejection}` });
      }
      try {
        return await handler(request);
      } catch (error) {
        // ToolNode validates arguments before invoking the tool body. Keep its
        // feedback, but mark failures explicitly so they cannot commit controls.
        const cause = error instanceof ToolInvocationError ? error.toolError : error;
        if (!(cause instanceof ToolInputParsingException)) throw error;
        return new ToolMessage({
          name: request.toolCall.name, tool_call_id: request.toolCall.id!, status: 'error',
          content: cause.message,
        });
      }
    },
  });
}
