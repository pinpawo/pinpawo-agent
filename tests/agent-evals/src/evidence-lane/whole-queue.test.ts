import { wholeQueue } from './whole-queue-hooks';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';

const { runRecovery } = await import('./recovery');
const { call, complete, dispatch, Script } = await import('../queue-root-fixture');
const { codes } = await import('../current-work/cases');
const { getAgentMessageLane, getAgentMessageMetadata, setAgentMessageMetadata } =
  await import('../../../../packages/pet-agent/src/agent/messages');
const lookup = 'query_agent_messages';

function reports(messages: BaseMessage[], capability: string) {
  return messages.filter(m => getAgentMessageLane(m) === 'evidence'
    && getAgentMessageMetadata(m).capability === capability);
}

class Resume extends Script {
  readonly historyBindings: boolean[] = [];
  override bindTools(tools: unknown[] = []) {
    const has = (name: string) => tools.some(t => t !== null && typeof t === 'object' && 'name' in t && t.name === name);
    if (has('update_plan')) this.historyBindings.push(has(lookup));
    return this;
  }

  override async _generate(messages: BaseMessage[]) {
    const response = await super._generate(messages);
    if (response.generations[0].message.tool_calls?.length) return response;
    // Only copy numbers from the actual model request, never the fixture ledger.
    const results = messages.filter(m => ToolMessage.isInstance(m) && m.name === lookup);
    const text = [...reports(messages, 'north'), ...results, ...reports(messages, 'east')]
      .flatMap(m => codes(m.text)).join(' ');
    return { generations: [{ message: new AIMessage(text), text }] };
  }
}

test('continued work after compaction compares direct reports and lookup across the Worker return', async () => {
  await Promise.all([false, true].map(expanded => wholeQueue.run(expanded, async () => {
    const model = new Resume([
      call('continue'), dispatch('east'), complete('east'),
      ...(expanded ? [] : [call(lookup, { capability: 'north', kind: 'delivery', detail: 'full' })]),
      new AIMessage(''),
    ]);
    const row = await runRecovery({ name: 'waiting', variant: 'terms', longDelivery: true, model });
    assert.equal(row.summaryNorth, false);
    assert.equal(row.initialNorth, expanded);
    assert.equal(row.finalNorth, true);
    assert.equal(row.hitNorth, !expanded);
    assert.equal(row.queries.length, expanded ? 0 : 1);
    assert.deepEqual(row.issued, ['east']);
    assert.ok(row.passed && !row.duplicate);
    const supervisor = model.inputs.slice(1);
    assert.ok(supervisor.length >= 3);
    assert.deepEqual(model.historyBindings, supervisor.map(() => !expanded));
    for (const messages of supervisor) {
      assert.equal(reports(messages, 'north').length, expanded ? 1 : 0);
      assert.equal(reports(messages, 'badge').length, expanded ? 24 : 0);
    }
    assert.equal(reports(supervisor.at(-1)!, 'east').length, 1);
  })));
  assert.equal(wholeQueue.getStore(), undefined);
});

test('the comparison only includes allocated item IDs on a successful continue in this run', async () => {
  const { selectSupervisorMessages } = await import('../../../../packages/pet-agent/src/agent/orchestrator/messageViews');
  const { createDeliveryResult, withDeliveryCalls } = await import('../../../../packages/pet-agent/src/testing/capabilityDelivery');
  const ids = ['work-list-1', 'work-list-02', 'work-list-4', 'work-list-5', 'work-list-old-1'];
  const past = withDeliveryCalls(ids.map(id => createDeliveryResult({
    id, workItemId: id, delegationId: id, runId: id, sourceLane: 'capability:general',
    task: 'Inspect', result: id, createdAt: '2026-01-01T00:00:00Z',
  })));
  function scope(name: string, runId: string, status: 'success' | 'error' = 'success') {
    const receipt = setAgentMessageMetadata(new ToolMessage({ name, tool_call_id: 'route', status, content: 'handoff' }),
      { runId, lane: 'entry_routing' });
    return wholeQueue.run(true, () => selectSupervisorMessages({
      mode: 'boundary', runId: 'now', inputId: 'step', messages: [...past, receipt],
      workQueue: { idPrefix: 'work-list', nextSerial: 5, items: [
        { id: 'work-list-3', capability: 'general', objective: 'Inspect', status: 'pending' },
      ] },
      catalog: { registryDigest: 'test', capabilityNames: ['general'], entries: [] },
      capabilityDisclosure: { registryDigest: 'test', disclosedCapabilityNames: [] },
    }).directReadRunIds);
  }
  assert.deepEqual(scope('continue', 'now'), new Set(['now', 'work-list-1', 'work-list-4']));
  assert.deepEqual(scope('continue', 'now', 'error'), new Set(['now']));
  assert.deepEqual(scope('continue', 'past'), new Set(['now']));
  assert.deepEqual(scope('delegate_once', 'now'), new Set(['now']));
});
