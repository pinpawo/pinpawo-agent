import { ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { z } from 'zod';
import { WorkQueueError, workQueueChangeSchema, type WorkItem, type WorkQueue } from './queue';

/** Bind to one caller-owned queue. The caller owns execution and its receipts. */
export function createWorkQueueTools(
  queue: WorkQueue,
  delegate: (item: WorkItem, briefing?: string) => string | Promise<string>,
) {
  function failure(name: string, runtime: ToolRuntime, error: unknown) {
    if (!(error instanceof WorkQueueError)) throw error;
    return new ToolMessage({
      name, tool_call_id: runtime.toolCallId ?? runtime.toolCall?.id, status: 'error',
      content: JSON.stringify({ error: error.message, items: queue.list() }),
    });
  }

  const listWork = tool(() => JSON.stringify({ items: queue.list() }), {
    name: 'list_work',
    description: 'Read the queue.',
    schema: z.object({}).strict(),
  });

  const updatePlan = tool((change, runtime: ToolRuntime) => {
    try {
      return JSON.stringify({ items: queue.apply(change) });
    } catch (error) {
      return failure('update_plan', runtime, error);
    }
  }, {
    name: 'update_plan',
    description: 'Submit incremental changes together. Add work, edit unattempted items, complete delivered items, or remove pending items. Changes do not dispatch work.',
    schema: workQueueChangeSchema,
  });

  const delegateCapability = tool(async ({ item, briefing }, runtime: ToolRuntime) => {
    try {
      return await queue.dispatch(item, target => delegate(target, briefing));
    } catch (error) {
      return failure('delegate_capability', runtime, error);
    }
  }, {
    name: 'delegate_capability',
    description: 'Delegate a pending item by its stable queue ID. The result does not mark the item complete.',
    schema: z.object({
      item: z.string().min(1).describe('Exact item ID from list_work.'),
      briefing: z.string().optional(),
    }).strict(),
  });

  return { listWork, updatePlan, delegateCapability };
}
