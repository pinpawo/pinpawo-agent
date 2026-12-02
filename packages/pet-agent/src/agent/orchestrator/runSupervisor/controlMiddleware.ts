import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { ToolInputParsingException } from '@langchain/core/tools';
import { createMiddleware, ToolInvocationError } from 'langchain';
import { currentSupervisorTask, supervisorAgentStateSchema } from './state';
import { SupervisorDecisionError } from './controlContext';
import { isSupervisorControlTool } from './protocol';
import { Command } from '@langchain/langgraph';
import type { RunSupervisorInput } from './runner';
import { supervisorControlContext } from './input';
import { supervisorWorkMessages } from './workMessages';
import { mergeCapabilityDisclosure } from './capabilityDisclosure';
import { selectPlannedDelegation } from './delegateCapabilityTool';

export function createSupervisorControlValidationMiddleware(input: RunSupervisorInput, messageCount: number) {
  return createMiddleware({
    name: 'SupervisorControlValidation',
    stateSchema: supervisorAgentStateSchema,
    wrapToolCall: async (request, handler) => {
      // Plan changes and delegation depend on the preceding tool result.
      const message = request.state.messages.at(-1);
      const calls = AIMessage.isInstance(message) ? message.tool_calls ?? [] : [];
      if (calls.length > 1 && calls.some(call => isSupervisorControlTool(call.name))) {
        return new ToolMessage({ name: request.toolCall.name, tool_call_id: request.toolCall.id!, status: 'error',
          content: 'Plan changes and delegation must be called individually. Retry one tool at a time; none of this batch was executed.' });
      }
      try {
        if (request.toolCall.name === 'delegate_capability') {
          const callId = request.toolCall.id!;
          const plan = request.state.runSupervisorState;
          // Keep rejected calls on the existing Root feedback path.
          const target = currentSupervisorTask(plan) ? selectPlannedDelegation(plan, callId) : null;
          return new Command({ graph: Command.PARENT, goto: 'capability', update: {
            runDelegationTarget: target,
            runSupervisorState: plan,
            runCapabilityDisclosure: mergeCapabilityDisclosure(input.capabilityDisclosure,
              request.state.disclosedCapabilityNames ?? []),
            messages: supervisorWorkMessages(supervisorControlContext(input), request.state.messages.slice(messageCount), true),
          } });
        }
        return await handler(request);
      } catch (error) {
        // ToolNode validates arguments before invoking the tool body. Keep its
        // feedback, but mark failures explicitly so they cannot commit controls.
        const cause = error instanceof ToolInvocationError ? error.toolError : error;
        if (!(cause instanceof ToolInputParsingException) && !(cause instanceof SupervisorDecisionError)) throw error;
        const plan = cause instanceof SupervisorDecisionError ? request.state.runSupervisorState : null;
        return new ToolMessage({
          name: request.toolCall.name, tool_call_id: request.toolCall.id!, status: 'error',
          content: plan ? JSON.stringify({ error: cause.message, currentTask: currentSupervisorTask(plan), plan }) : cause.message,
        });
      }
    },
  });
}
