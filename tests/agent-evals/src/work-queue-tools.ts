import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { createMiddleware } from 'langchain';
import { createWorkQueue, workQueueChangeSchema } from '../../../packages/pet-agent/src/agent/workQueue/queue';
import {
  createWorkQueueTools, workQueueEdit, type workQueueStateSchema,
} from '../../../packages/pet-agent/src/agent/workQueue/tools';

export type Arm = 'A' | 'B' | 'C';

// A also uses manage_work({}) or empty edit lists to read the queue.
function isManageRead(args: Record<string, unknown>) {
  return args != null && Object.values(args).every(value => Array.isArray(value) && value.length === 0);
}

// All arms edit one State field. Reject the whole batch before any simulated issuance.
export const queueEditGuard = createMiddleware({
  name: 'QueueEditGuard',
  wrapToolCall: async (request, handler) => {
    const last = request.state.messages.at(-1);
    const calls = AIMessage.isInstance(last) ? last.tool_calls ?? [] : [];
    if (calls.length > 1 && calls.some(({ name, args }) =>
      name === 'update_plan' || name === 'complete_work' || (name === 'manage_work' && !isManageRead(args)))) {
      return new ToolMessage({
        name: request.toolCall.name, tool_call_id: request.toolCall.id!, status: 'error',
        content: 'None of this batch was executed. Submit each checklist edit in a separate call and wait for its result.',
      });
    }
    return handler(request);
  },
});

export function experimentTools(arm: Arm, delegate: Parameters<typeof createWorkQueueTools>[0]) {
  const tools = createWorkQueueTools(delegate);
  if (arm === 'B') return Object.values(tools);
  const { listWork, delegateCapability } = tools;

  if (arm === 'A') {
    const edit = workQueueEdit('manage_work');
    const manage = tool((change, runtime: ToolRuntime<typeof workQueueStateSchema>) => {
      if (!isManageRead(change)) return edit(change, runtime);
      return JSON.stringify({ items: createWorkQueue(runtime.state.workQueue).list() });
    }, {
      name: 'manage_work',
      description: 'Read the queue with {} or submit changes. ' + tools.updatePlan.description,
      schema: workQueueChangeSchema,
    });
    return [manage, delegateCapability];
  }
  const update = tool(workQueueEdit('update_plan'), {
    name: 'update_plan',
    description: 'Add work, edit pending items, or remove them. Changes do not dispatch work.',
    schema: workQueueChangeSchema.omit({ complete: true }),
  });
  const complete = tool(workQueueEdit('complete_work'), {
    name: 'complete_work', description: 'Mark pending items complete. Changes do not dispatch work.',
    schema: workQueueChangeSchema.pick({ complete: true }).required(),
  });
  return [listWork, update, complete, delegateCapability];
}
