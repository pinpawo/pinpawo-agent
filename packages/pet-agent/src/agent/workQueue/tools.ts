import { ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { z } from 'zod';
import { z as z4 } from 'zod/v4';
import {
  createWorkQueue, WorkQueueError, workQueueChangeSchema, workQueueSnapshotSchema,
  type WorkItem, type WorkQueue, type WorkQueueChange, type WorkQueueSnapshot,
} from './queue';

export const workQueueStateSchema = z4.object({
  workQueue: z4.custom<WorkQueueSnapshot>(value => workQueueSnapshotSchema.safeParse(value).success),
});
type QueueState = z4.infer<typeof workQueueStateSchema>;

export const delegateCapabilitySchema = z.object({
  item: z.string().min(1).describe('Exact ID of a pending item.'),
  briefing: z.string().optional(),
}).strict();

function failure(name: string, runtime: ToolRuntime, queue: WorkQueue, error: unknown) {
  if (!(error instanceof WorkQueueError)) throw error;
  return new ToolMessage({
    name, tool_call_id: runtime.toolCallId, status: 'error',
    content: JSON.stringify({ error: error.message, items: queue.list() }),
  });
}

/** Publish the new snapshot and its matching receipt in one graph update. */
export function workQueueEdit(name: string, capabilityNames?: readonly string[]) {
  return (change: WorkQueueChange, runtime: ToolRuntime<QueueState>) => {
    const queue = createWorkQueue(runtime.state.workQueue);
    try {
      const edits = [...(change.add ?? []), ...(change.update ?? [])];
      if (capabilityNames && edits.some(edit => edit.capability && !capabilityNames.includes(edit.capability))) {
        throw new WorkQueueError('Work selects a capability outside the current catalog.');
      }
      const content = JSON.stringify({ items: queue.apply(change) });
      const receipt = new ToolMessage({ name, tool_call_id: runtime.toolCallId, status: 'success', content });
      return new Command({ update: { workQueue: queue.snapshot(), messages: [receipt] } });
    } catch (error) {
      return failure(name, runtime, queue, error);
    }
  };
}

export function createWorkQueueTools<State extends QueueState = QueueState, Output = string>(
  delegate: (item: WorkItem, briefing: string | undefined, runtime: ToolRuntime<State>) => Output | Promise<Output>,
  capabilityNames?: readonly string[],
) {
  const listWork = tool((_, { state }: ToolRuntime<QueueState>) => {
    return JSON.stringify({ items: createWorkQueue(state.workQueue).list() });
  }, {
    name: 'list_work',
    description: 'List current work items with their IDs, capabilities, objectives and status.',
    schema: z.object({}).strict(),
  });

  const updatePlan = tool(workQueueEdit('update_plan', capabilityNames), {
    name: 'update_plan', verboseParsingErrors: true,
    description: 'Add items or edit, complete or remove pending items. Checklist changes do not dispatch work.',
    schema: workQueueChangeSchema,
  });

  const delegateCapability = tool(async ({ item, briefing }, runtime: ToolRuntime<State>) => {
    const queue = createWorkQueue(runtime.state.workQueue);
    try {
      return await queue.dispatch(item, target => delegate(target, briefing, runtime));
    } catch (error) {
      return failure('delegate_capability', runtime, queue, error);
    }
  }, {
    name: 'delegate_capability', verboseParsingErrors: true,
    description: 'Run a pending item by ID with an optional briefing. The result leaves its checklist status unchanged.',
    schema: delegateCapabilitySchema,
  });

  return { listWork, updatePlan, delegateCapability };
}
