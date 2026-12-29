import { ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import type { Command } from '@langchain/langgraph';
import { z } from 'zod';
import { WorkQueueError, workQueueChangeSchema, type WorkItem, type WorkQueue } from './queue';

export const delegateCapabilitySchema = z.object({
  item: z.string().min(1).describe('Exact ID of a pending item.'),
  briefing: z.string().optional(),
}).strict();

/** A graph-backed edit publishes its snapshot and receipt in the same update. */
type QueueBinding<State> = {
  read(runtime: ToolRuntime<State>): WorkQueue;
  commit(queue: WorkQueue, receipt: ToolMessage): Command;
};

export function createWorkQueueTools<State = unknown, Output = string>(
  source: WorkQueue | QueueBinding<State>,
  delegate: (item: WorkItem, briefing: string | undefined, runtime: ToolRuntime<State>) => Output | Promise<Output>,
  capabilityNames?: readonly string[],
) {
  const read = (runtime: ToolRuntime<State>) => 'read' in source ? source.read(runtime) : source;
  function failure(name: string, runtime: ToolRuntime, queue: WorkQueue, error: unknown) {
    if (!(error instanceof WorkQueueError)) throw error;
    return new ToolMessage({
      name, tool_call_id: runtime.toolCallId ?? runtime.toolCall?.id, status: 'error',
      content: JSON.stringify({ error: error.message, items: queue.list() }),
    });
  }

  const listWork = tool((_, runtime: ToolRuntime<State>) => JSON.stringify({ items: read(runtime).list() }), {
    name: 'list_work',
    description: 'List current work items with their IDs, capabilities, objectives and status.',
    schema: z.object({}).strict(),
  });

  const updatePlan = tool((change, runtime: ToolRuntime<State>) => {
    const queue = read(runtime);
    try {
      const edits = [...(change.add ?? []), ...(change.update ?? [])];
      if (capabilityNames && edits.some(edit => edit.capability && !capabilityNames.includes(edit.capability))) {
        throw new WorkQueueError('Work selects a capability outside the current catalog.');
      }
      const content = JSON.stringify({ items: queue.apply(change) });
      if (!('commit' in source)) return content;
      return source.commit(queue, new ToolMessage({
        name: 'update_plan', tool_call_id: runtime.toolCallId, status: 'success', content,
      }));
    } catch (error) {
      return failure('update_plan', runtime, queue, error);
    }
  }, {
    name: 'update_plan', verboseParsingErrors: true,
    description: 'Add items or edit, complete or remove pending items. Checklist changes do not dispatch work.',
    schema: workQueueChangeSchema,
  });

  const delegateCapability = tool(async ({ item, briefing }, runtime: ToolRuntime<State>) => {
    const queue = read(runtime);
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
