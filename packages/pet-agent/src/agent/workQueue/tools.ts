import { ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { z } from 'zod';
import { WorkQueueError, workQueueChangeSchema, type WorkItem, type WorkQueue } from './queue';

export const delegateCapabilitySchema = z.object({
  item: z.string().min(1).describe('Exact ID of a pending item.'),
  briefing: z.string().optional(),
}).strict();

/** Bind to one caller-owned queue. The caller owns execution and its receipts. */
export function createWorkQueueTools<State = unknown, Output = string>(
  queue: WorkQueue,
  delegate: (item: WorkItem, briefing: string | undefined, runtime: ToolRuntime<State>) => Output | Promise<Output>,
  capabilityNames?: readonly string[],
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
    description: 'List current work items with their IDs, capabilities, objectives and status.',
    schema: z.object({}).strict(),
  });

  const updatePlan = tool((change, runtime: ToolRuntime) => {
    try {
      const edits = [...(change.add ?? []), ...(change.update ?? [])];
      if (capabilityNames && edits.some(edit => edit.capability && !capabilityNames.includes(edit.capability))) {
        throw new WorkQueueError('Work selects a capability outside the current catalog.');
      }
      return JSON.stringify({ items: queue.apply(change) });
    } catch (error) {
      return failure('update_plan', runtime, error);
    }
  }, {
    name: 'update_plan', verboseParsingErrors: true,
    description: 'Add items or edit, complete or remove pending items. Checklist changes do not dispatch work.',
    schema: workQueueChangeSchema,
  });

  const delegateCapability = tool(async ({ item, briefing }, runtime: ToolRuntime<State>) => {
    try {
      return await queue.dispatch(item, target => delegate(target, briefing, runtime));
    } catch (error) {
      return failure('delegate_capability', runtime, error);
    }
  }, {
    name: 'delegate_capability', verboseParsingErrors: true,
    description: 'Run a pending item by ID with an optional briefing. The result leaves its checklist status unchanged.',
    schema: delegateCapabilitySchema,
  });

  return { listWork, updatePlan, delegateCapability };
}
