import { ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { WorkQueueError, workQueueChangeSchema, type WorkQueue, type WorkQueueChange } from '../../../packages/pet-agent/src/agent/workQueue/queue';
import { createWorkQueueTools } from '../../../packages/pet-agent/src/agent/workQueue/tools';

export type Arm = 'A' | 'B' | 'C';

export function experimentTools(
  arm: Arm,
  queue: WorkQueue,
  delegate: Parameters<typeof createWorkQueueTools>[1],
) {
  const tools = createWorkQueueTools(queue, delegate);
  if (arm === 'B') return Object.values(tools);
  const { listWork, delegateCapability } = tools;

  function apply(name: string) {
    return (change: WorkQueueChange, runtime: ToolRuntime) => {
      try {
        return JSON.stringify({ items: queue.apply(change) });
      } catch (error) {
        if (!(error instanceof WorkQueueError)) throw error;
        return new ToolMessage({
          name, tool_call_id: runtime.toolCallId ?? runtime.toolCall?.id, status: 'error',
          content: JSON.stringify({ error: error.message, items: queue.list() }),
        });
      }
    };
  }

  if (arm === 'A') {
    const manage = tool(apply('manage_work'), {
      name: 'manage_work',
      description: 'Read the queue with {} or submit changes. ' + tools.updatePlan.description,
      schema: workQueueChangeSchema,
    });
    return [manage, delegateCapability];
  }
  const update = tool(apply('update_plan'), {
    name: 'update_plan',
    description: 'Add work, edit pending items, or remove them. Changes do not dispatch work.',
    schema: workQueueChangeSchema.omit({ complete: true }),
  });
  const complete = tool(apply('complete_work'), {
    name: 'complete_work', description: 'Mark pending items complete. Changes do not dispatch work.',
    schema: workQueueChangeSchema.pick({ complete: true }).required(),
  });
  return [listWork, update, complete, delegateCapability];
}
