import assert from 'node:assert/strict';
import test from 'node:test';
import { ToolMessage } from '@langchain/core/messages';
import { ToolInputParsingException, type StructuredToolInterface } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { createWorkQueue } from '../../../packages/pet-agent/src/agent/workQueue/queue';
import { experimentTools } from './work-queue-tools';

const arms = {
  A: ['manage_work', 'delegate_capability'],
  B: ['list_work', 'update_plan', 'delegate_capability'],
  C: ['list_work', 'update_plan', 'complete_work', 'delegate_capability'],
};

for (const arm of ['A', 'B', 'C'] as const) {
  test(`queue tools ${arm} separate explicit dispatch from task status`, async () => {
    const deliveries: string[] = [];
    let queue = createWorkQueue('q');
    const tools = experimentTools(arm, (item, briefing) => {
      deliveries.push(item.id);
      return JSON.stringify({ id: item.id, briefing });
    });
    assert.deepEqual(tools.map(t => t.name), arms[arm]);
    const read = arm === 'A' ? 'manage_work' : 'list_work';
    const edit = arm === 'A' ? 'manage_work' : 'update_plan';
    const complete = arm === 'C' ? 'complete_work' : edit;

    async function call(name: string, args: Record<string, unknown>, status = 'success') {
      const tool: StructuredToolInterface = tools.find(t => t.name === name)!;
      const id = crypto.randomUUID();
      const state = { workQueue: queue.snapshot() };
      let message = await tool.invoke({ type: 'tool_call', name, args, id }, { configurable: {}, state, toolCallId: id });
      if (message instanceof Command) {
        queue = createWorkQueue(message.update.workQueue);
        message = message.update.messages[0];
      }
      assert.ok(ToolMessage.isInstance(message));
      assert.deepEqual([message.name, message.tool_call_id, message.status], [name, id, status]);
      return JSON.parse(message.text);
    }

    const add = ['North', 'East'].map(objective => ({ capability: 'issue', objective }));
    if (read !== edit) await assert.rejects(call(read, { add }), ToolInputParsingException);
    const initial = await call(edit, { add });
    assert.deepEqual(await call(read, {}), initial);
    const [north, east] = queue.list();
    const done = { complete: [east.id] };
    assert.deepEqual((await call(complete, { complete: ['unknown'] }, 'error')).items, initial.items);
    await assert.rejects(call('delegate_capability', {}), ToolInputParsingException);
    assert.deepEqual(deliveries, []);
    assert.deepEqual(await call('delegate_capability', { item: east.id, briefing: 'East' }),
      { id: east.id, briefing: 'East' });
    assert.equal(queue.get(east.id)?.status, 'pending');
    if (arm === 'C') await assert.rejects(call(edit, done), ToolInputParsingException);
    await call(complete, done);
    assert.deepEqual((await call(read, {})).items, [north, { ...east, status: 'completed' }]);
    await call(complete, { complete: [north.id] });
    assert.equal(queue.get(north.id)?.status, 'completed');
    assert.deepEqual(deliveries, [east.id]);
  });
}
