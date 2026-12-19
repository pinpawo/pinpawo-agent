import assert from 'node:assert/strict';
import test from 'node:test';
import { ToolMessage } from '@langchain/core/messages';
import type { StructuredToolInterface } from '@langchain/core/tools';
import { toJsonSchema } from '@langchain/core/utils/json_schema';
import { createWorkQueue, type ExecutionEvidence } from './queue';
import { createWorkQueueTools } from './tools';

const north = { capability: 'issue', objective: 'North' };
const east = { capability: 'issue', objective: 'East' };
const south = { capability: 'issue', objective: 'South' };

test('both tools expose inline schemas and delegation always requires an explicit target', () => {
  const queue = createWorkQueue('q', () => 'none');
  const { manageWork, delegateCapability } = createWorkQueueTools(queue, () => '');
  const management = toJsonSchema(manageWork.schema);
  assert.ok('properties' in management && management.properties);
  assert.deepEqual(Object.keys(management.properties).sort(), ['add', 'complete', 'remove', 'update']);
  const delegation = toJsonSchema(delegateCapability.schema);
  assert.ok('required' in delegation);
  assert.deepEqual(delegation.required, ['item']);
  for (const schema of [management, delegation]) {
    assert.ok('type' in schema && schema.type === 'object');
    assert.ok(!JSON.stringify(schema).includes('"$ref"'));
  }
});

async function invoke(tool: StructuredToolInterface, args: Record<string, unknown>, status = 'success') {
  const id = crypto.randomUUID();
  const result = await tool.invoke({ type: 'tool_call', name: tool.name, id, args });
  assert.ok(ToolMessage.isInstance(result));
  assert.equal(result.tool_call_id, id);
  assert.equal(result.status, status);
  return result.text;
}

test('manage_work edits only the specified items and never dispatches them', async () => {
  const queue = createWorkQueue('q', () => 'none');
  const { manageWork } = createWorkQueueTools(queue, () => assert.fail('Unexpected dispatch'));
  const added = await invoke(manageWork, { add: [north, east, south] });
  assert.deepEqual(JSON.parse(added).items, queue.list());
  const [a, b, c] = queue.list();
  const revised = await invoke(manageWork, {
    update: [{ id: b.id, objective: 'East annex' }], remove: [a.id],
  });
  assert.deepEqual(JSON.parse(revised).items, [{ ...b, objective: 'East annex' }, c]);
  const denied = await invoke(manageWork, { add: [north], complete: [b.id] }, 'error');
  assert.deepEqual(JSON.parse(denied).items, JSON.parse(revised).items);
  assert.equal(await invoke(manageWork, {}), revised);
  await assert.rejects(invoke(manageWork, { tasks: [north] }));
  assert.equal(await invoke(manageWork, {}), revised);
});

test('delegating the last item first and retrying another preserves queue order', async () => {
  const evidence = new Map<string, ExecutionEvidence>();
  const queue = createWorkQueue('p', id => evidence.get(id) ?? 'none');
  const effects: [string, string | undefined][] = [];
  const { manageWork, delegateCapability } = createWorkQueueTools(queue, async (item, briefing) => {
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
  await invoke(manageWork, { complete: [c.id, b.id] }, 'error');
  assert.equal(queue.get(c.id)?.status, 'pending');
  await invoke(delegateCapability, { item: b.id, briefing: 'Retry East' });
  await invoke(manageWork, { complete: [b.id, c.id] });
  await invoke(delegateCapability, { item: c.id }, 'error');
  assert.deepEqual(effects, [[c.id, undefined], [b.id, undefined], [b.id, 'Retry East']]);
  assert.deepEqual(queue.list().map(item => item.id), [a.id, b.id, c.id]);
  assert.deepEqual(queue.list().filter(item => item.status === 'pending'), [a]);
});
