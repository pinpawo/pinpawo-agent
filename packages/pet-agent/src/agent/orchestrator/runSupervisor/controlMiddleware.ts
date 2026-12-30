import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { ToolInputParsingException } from '@langchain/core/tools';
import { createMiddleware, ToolInvocationError } from 'langchain';
import { createWorkQueue, type WorkQueue, type WorkQueueSnapshot } from '../../workQueue/queue';
import { supervisorAgentStateSchema } from './state';
import { delegateCapabilitySchema, isSupervisorControlTool } from './protocol';
import type { RunSupervisorInput } from './runner';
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

type BatchDecision = 'tools' | 'parallel' | { rejection: string };

export function checkBatch(response: AIMessage, input: RunSupervisorInput, snapshot: WorkQueueSnapshot): BatchDecision {
  const calls = response.tool_calls ?? [];
  if (!calls.some(call => isSupervisorControlTool(call.name))) return 'tools';
  if (response.invalid_tool_calls?.length) return { rejection: 'Correct the malformed tool calls and retry.' };
  if (calls.length < 2) return 'tools';
  const rejection = batchError(calls, input, createWorkQueue(snapshot));
  return rejection ? { rejection } : 'parallel';
}

export function createSupervisorControlValidationMiddleware(input: RunSupervisorInput, messageCount: number) {
  // One middleware per Supervisor invocation. Every new response replaces the previous decision.
  let batch: BatchDecision | undefined;
  return createMiddleware({
    name: 'SupervisorControlValidation',
    stateSchema: supervisorAgentStateSchema,
    // Intercept the complete, ID-normalized response before LangChain fans out
    // tool calls. One parent command owns the queue snapshot and native request.
    wrapModelCall: async (request, handler) => {
      const response = await handler(request);
      batch = checkBatch(response, input, request.state.workQueue);
      if (batch !== 'parallel') return response;
      return delegationHandoff(input, request.state.workQueue,
        [...request.state.messages.slice(messageCount), response], request.state.disclosedCapabilityNames, null);
    },
    wrapToolCall: async (request, handler) => {
      // A restart can enter ToolNode directly. Recheck synchronously before any sibling call runs.
      if (batch === undefined) {
        const response = request.state.messages.at(-1);
        if (!AIMessage.isInstance(response)) throw new Error('Supervisor tool calls require a model response.');
        batch = checkBatch(response, input, request.state.workQueue);
      }
      if (batch === 'parallel') throw new Error('Parallel delegations must be handed to Root together.');
      if (batch !== 'tools') {
        return new ToolMessage({ name: request.toolCall.name, tool_call_id: request.toolCall.id!, status: 'error',
          content: `None of this batch was executed. ${batch.rejection}` });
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
