import assert from 'node:assert/strict';
import test from 'node:test';
import { ToolMessage } from '@langchain/core/messages';
import { ToolInputParsingException, type StructuredToolInterface } from '@langchain/core/tools';
import { toJsonSchema } from '@langchain/core/utils/json_schema';
import { createWorkQueue, type ExecutionEvidence } from './queue';
import { createWorkQueueTools } from './tools';

const north = { capability: 'issue', objective: 'North' };
const east = { capability: 'issue', objective: 'East' };
const south = { capability: 'issue', objective: 'South' };

test('the queue tools expose separate inline schemas for reading, editing and explicit delegation', () => {
  const queue = createWorkQueue('q', () => 'none');
  const { listWork, updatePlan, delegateCapability } = createWorkQueueTools(queue, () => '');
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

async function invoke(tool: StructuredToolInterface, args: Record<string, unknown>, status = 'success') {
  const id = crypto.randomUUID();
  const result = await tool.invoke({ type: 'tool_call', name: tool.name, id, args });
  assert.ok(ToolMessage.isInstance(result));
  assert.equal(result.name, tool.name);
  assert.equal(result.tool_call_id, id);
  assert.equal(result.status, status);
  return result.text;
}

test('list_work reads fresh evidence and update_plan commits a mixed batch atomically without dispatch', async () => {
  const delivered = new Set<string>();
  const queue = createWorkQueue('q', id => delivered.has(id) ? 'delivered' : 'none');
  const { listWork, updatePlan } = createWorkQueueTools(queue, () => assert.fail('Unexpected dispatch'));
  const read = async () => JSON.parse(await invoke(listWork, {})).items;
  const initial = await invoke(updatePlan, { add: [north, east, south] });
  const added = queue.list();
  assert.deepEqual(JSON.parse(initial).items, added);
  const [a, b, c] = added;
  const batch = {
    remove: [a.id], update: [{ id: b.id, objective: 'East annex' }], complete: [c.id], add: [north],
  };
  await assert.rejects(invoke(listWork, batch), ToolInputParsingException);
  await assert.rejects(invoke(updatePlan, { tasks: [north] }), ToolInputParsingException);
  const denied = await invoke(updatePlan, batch, 'error');
  assert.deepEqual(JSON.parse(denied).items, added);
  assert.deepEqual(await read(), added);

  delivered.add(c.id);
  assert.deepEqual(await read(), [a, b, { ...c, execution: 'delivered' }]);
  const revised = JSON.parse(await invoke(updatePlan, batch)).items;
  assert.deepEqual(revised, [
    { ...b, objective: 'East annex' },
    { ...c, execution: 'delivered', status: 'completed' },
    { ...north, id: queue.list()[2].id, execution: 'none', status: 'pending' },
  ]);
  assert.deepEqual(await read(), revised);
});

test('delegating the last item first and retrying another preserves queue order', async () => {
  const evidence = new Map<string, ExecutionEvidence>();
  const queue = createWorkQueue('p', id => evidence.get(id) ?? 'none');
  const effects: [string, string | undefined][] = [];
  const { updatePlan, delegateCapability } = createWorkQueueTools(queue, async (item, briefing) => {
    effects.push([item.id, briefing]);
    const outcome = item.objective === 'East' && !evidence.has(item.id) ? 'attempted' : 'delivered';
    evidence.set(item.id, outcome);
    return outcome;
  });
  const [a, b, c] = queue.apply({ add: [north, east, south] });
  await invoke(delegateCapability, { item: c.id });
  assert.deepEqual(queue.list().map(item => item.id), [a.id, b.id, c.id]);
  await assert.rejects(invoke(delegateCapability, { briefing: 'East' }));
  await invoke(delegateCapability, { item: 'other-1' }, 'error');
  assert.deepEqual(effects, [[c.id, undefined]]);

  assert.equal(await invoke(delegateCapability, { item: b.id }), 'attempted');
  await invoke(updatePlan, { complete: [c.id, b.id] }, 'error');
  assert.equal(queue.get(c.id)?.status, 'pending');
  await invoke(delegateCapability, { item: b.id, briefing: 'Retry East' });
  await invoke(updatePlan, { complete: [b.id, c.id] });
  await invoke(delegateCapability, { item: c.id }, 'error');
  assert.deepEqual(effects, [[c.id, undefined], [b.id, undefined], [b.id, 'Retry East']]);
  assert.deepEqual(queue.list().map(item => item.id), [a.id, b.id, c.id]);
  assert.deepEqual(queue.list().filter(item => item.status === 'pending'), [a]);
});
