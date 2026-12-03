import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { ToolInputParsingException } from '@langchain/core/tools';
import { createMiddleware, ToolInvocationError } from 'langchain';
import { supervisorAgentStateSchema } from './state';
import { planDecisionFeedback, SupervisorDecisionError } from './controlContext';
import { isSupervisorControlTool } from './protocol';
import type { SupervisorWork } from './runner';

export function createSupervisorControlValidationMiddleware(work: SupervisorWork) {
  return createMiddleware({
    name: 'SupervisorControlValidation',
    stateSchema: supervisorAgentStateSchema,
    wrapToolCall: async (request, handler) => {
      // Queue changes and delegation depend on the preceding tool result.
      const message = request.state.messages.at(-1);
      const calls = AIMessage.isInstance(message) ? message.tool_calls ?? [] : [];
      if (calls.length > 1 && calls.some(call => isSupervisorControlTool(call.name))) {
        return new ToolMessage({ name: request.toolCall.name, tool_call_id: request.toolCall.id!, status: 'error',
          content: 'Queue changes and delegation must be called individually. Retry one tool at a time; none of this batch was executed.' });
      }
      try {
        return await handler(request);
      } catch (error) {
        // ToolNode validates arguments before invoking the tool body. Keep its
        // feedback, but mark failures explicitly so they cannot commit controls.
        const cause = error instanceof ToolInvocationError ? error.toolError : error;
        if (!(cause instanceof ToolInputParsingException) && !(cause instanceof SupervisorDecisionError)) throw error;
        const plan = cause instanceof SupervisorDecisionError && work !== 'once' ? request.state.runSupervisorState : null;
        return new ToolMessage({
          name: request.toolCall.name, tool_call_id: request.toolCall.id!, status: 'error',
          content: plan ? planDecisionFeedback(plan, cause.message) : cause.message,
        });
      }
    },
  });
}
