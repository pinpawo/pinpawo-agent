import assert from 'node:assert/strict';
import test from 'node:test';
import { ToolMessage } from '@langchain/core/messages';
import { ToolInputParsingException, type StructuredToolInterface } from '@langchain/core/tools';
import { toJsonSchema } from '@langchain/core/utils/json_schema';
import { Command } from '@langchain/langgraph';
import { createWorkQueue } from './queue';
import { createWorkQueueTools } from './tools';

const north = { capability: 'issue', objective: 'North' };
const east = { capability: 'issue', objective: 'East' };
const south = { capability: 'issue', objective: 'South' };

test('the queue tools expose separate inline schemas for reading, editing and explicit delegation', () => {
  const { listWork, updatePlan, delegateCapability } = createWorkQueueTools(() => '');
  assert.deepEqual([listWork.name, updatePlan.name, delegateCapability.name],
    ['list_work', 'update_plan', 'delegate_capability']);
  const read = toJsonSchema(listWork.schema);
  assert.ok('properties' in read);
  assert.deepEqual(read.properties, {});
  const management = toJsonSchema(updatePlan.schema);
  assert.ok('properties' in management && management.properties);
  assert.deepEqual(Object.keys(management.properties).sort(), ['add', 'complete', 'remove', 'update']);
  const delegation = toJsonSchema(delegateCapability.schema);
  assert.ok('required' in delegation);
  assert.deepEqual(delegation.required, ['item']);
  for (const schema of [read, management, delegation]) {
    assert.ok('type' in schema && schema.type === 'object');
    assert.ok(!JSON.stringify(schema).includes('"$ref"'));
  }
});

function queueSession(prefix: string) {
  const state = { workQueue: createWorkQueue(prefix).snapshot() };
  async function invoke(tool: StructuredToolInterface, args: Record<string, unknown>, status = 'success') {
    const id = crypto.randomUUID();
    let result = await tool.invoke({ type: 'tool_call', name: tool.name, id, args },
      { configurable: {}, state, toolCallId: id });
    assert.equal(result instanceof Command, tool.name === 'update_plan' && status === 'success');
    if (result instanceof Command) {
      assert.equal(result.update.messages.length, 1);
      state.workQueue = result.update.workQueue;
      result = result.update.messages[0];
    }
    assert.ok(ToolMessage.isInstance(result));
    assert.equal(result.name, tool.name);
    assert.equal(result.tool_call_id, id);
    assert.equal(result.status, status);
    return result.text;
  }
  return { invoke, list: () => createWorkQueue(state.workQueue).list() };
}

test('list_work reflects atomic updates including completion without dispatch', async () => {
  const { invoke, list } = queueSession('q');
  const { listWork, updatePlan } = createWorkQueueTools(() => assert.fail('Unexpected dispatch'));
  const read = async () => JSON.parse(await invoke(listWork, {})).items;
  const initial = await invoke(updatePlan, { add: [north, east, south] });
  const added = list();
  assert.deepEqual(JSON.parse(initial).items, added);
  const [a, b, c] = added;
  const batch = {
    remove: [a.id], update: [{ id: b.id, objective: 'East annex' }], complete: [c.id], add: [north],
  };
  await assert.rejects(invoke(listWork, batch), ToolInputParsingException);
  await assert.rejects(invoke(updatePlan, { tasks: [north] }), ToolInputParsingException);
  const denied = await invoke(updatePlan, { ...batch, complete: [c.id, 'unknown'] }, 'error');
  assert.deepEqual(JSON.parse(denied).items, added);
  assert.deepEqual(await read(), added);

  const revised = JSON.parse(await invoke(updatePlan, batch)).items;
  assert.deepEqual(revised, [
    { ...b, objective: 'East annex' },
    { ...c, status: 'completed' },
    { ...north, id: 'q-4', status: 'pending' },
  ]);
  assert.deepEqual(await read(), revised);
});

test('delegating the last item first and retrying another preserves queue order', async () => {
  const { invoke, list } = queueSession('p');
  const effects: [string, string | undefined][] = [];
  const { updatePlan, delegateCapability } = createWorkQueueTools(async (item, briefing) => {
    effects.push([item.id, briefing]);
    return item.objective === 'East' && !briefing ? 'try again' : 'success';
  });
  await invoke(updatePlan, { add: [north, east, south] });
  const [a, b, c] = list();
  await invoke(delegateCapability, { item: c.id });
  assert.deepEqual(list().map(item => item.id), [a.id, b.id, c.id]);
  await assert.rejects(invoke(delegateCapability, { briefing: 'East' }));
  await invoke(delegateCapability, { item: 'other-1' }, 'error');
  assert.deepEqual(effects, [[c.id, undefined]]);

  assert.equal(await invoke(delegateCapability, { item: b.id }), 'try again');
  assert.deepEqual(list(), [a, b, c]);
  assert.equal(await invoke(delegateCapability, { item: b.id, briefing: 'Retry East' }), 'success');
  await invoke(updatePlan, { complete: [b.id, c.id] });
  await invoke(delegateCapability, { item: c.id }, 'error');
  assert.deepEqual(effects, [[c.id, undefined], [b.id, undefined], [b.id, 'Retry East']]);
  assert.deepEqual(list().map(item => item.id), [a.id, b.id, c.id]);
  assert.deepEqual(list().filter(item => item.status === 'pending'), [a]);
});
