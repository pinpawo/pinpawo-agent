import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { getAgentMessageLane, getAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { visibleItems } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { codes } from '../current-work/cases';
import { call, complete, dispatch, Script } from '../queue-root-fixture';
import { runRecovery } from './recovery';

function reports(messages: BaseMessage[], capability: string) {
  return messages.filter(m => getAgentMessageLane(m) === 'evidence'
    && getAgentMessageMetadata(m).capability === capability);
}

class Resume extends Script {
  readonly historyBindings: boolean[] = [];
  override bindTools(tools: unknown[] = []) {
    const has = (name: string) => tools.some(t => t !== null && typeof t === 'object' && 'name' in t && t.name === name);
    if (has('update_plan')) this.historyBindings.push(has('query_agent_messages'));
    return this;
  }

  override async _generate(messages: BaseMessage[]) {
    const response = await super._generate(messages);
    if (response.generations[0].message.tool_calls?.length || response.generations[0].text) return response;
    // Only copy shipment numbers from the Evidence in the final model request.
    const text = [...reports(messages, 'north'), ...reports(messages, 'east')].flatMap(m => codes(m.text)).join(' ');
    return { generations: [{ message: new AIMessage(text), text }] };
  }
}

test('continue reads the same queue Evidence across compaction and a Worker return', async () => {
  const model = new Resume([call('continue'), dispatch('east'), complete('east'), new AIMessage('')]);
  const row = await runRecovery({ name: 'waiting', variant: 'terms', longDelivery: true, model });
  assert.equal(row.route, 'continue');
  assert.equal(row.summaryNorth, false);
  assert.equal(row.initialNorth, true);
  assert.equal(row.finalNorth, true);
  assert.equal(row.hitNorth, false);
  assert.deepEqual(row.queries, []);
  assert.deepEqual(row.issued, ['east']);
  assert.ok(row.passed && !row.duplicate);
  const supervisor = model.inputs.slice(1);
  assert.deepEqual(model.historyBindings, [false, false, false]);
  const snapshots = supervisor.map(messages => {
    const last = messages.at(-1);
    assert.ok(HumanMessage.isInstance(last));
    return visibleItems([last]);
  });
  const [east] = snapshots[0];
  assert.equal(east.capability, 'east');
  assert.equal(east.status, 'pending');
  assert.deepEqual(snapshots, [[east], [east], [{ ...east, status: 'completed' }]]);
  assert.deepEqual(supervisor.map(messages => reports(messages, 'east').length), [0, 1, 1]);
  const [north] = reports(supervisor[0], 'north');
  assert.ok(north.id);
  assert.equal(north.text.length, row.deliveryLength);
  for (const messages of supervisor) {
    assert.deepEqual(reports(messages, 'north').map(m => [m.id, m.text]), [[north.id, north.text]]);
    assert.equal(reports(messages, 'badge').length, 24);
    assert.ok(!readCapabilityExecutions(messages).some(r => r.execution.capability === 'north'));
  }
});

test('continue recovers ten shipment reports directly after three compactions', async () => {
  const model = new Resume([
    ...[1, 2, 3].map(i => new AIMessage('Handoff ' + i)),
    call('continue'), dispatch('east'), complete('east'), new AIMessage(''),
  ]);
  const row = await runRecovery({ name: 'waiting', variant: 'rolling', longDelivery: 'batch', model });
  assert.deepEqual(row.compactions.map(c => c.afterVisitors), [8, 16, 24]);
  assert.ok(row.compactions.every(c => c.shipmentCodesInInput === 0 && c.shipmentCodesInSummary === 0));
  assert.equal(row.shipmentCodesInitiallyVisible, 10);
  assert.equal(row.shipmentCodesFinallyVisible, 10);
  assert.equal(row.shipmentCodesReported, 10);
  assert.equal(row.shipmentCodesRetrieved, 0);
  assert.deepEqual(row.queries, []);
  assert.ok(row.passed);
});

test('reporting an unrelated badge fails even if both shipment numbers are correct', async () => {
  const model: Script = new Script([call('continue'), dispatch('east'), complete('east'), () => {
    const messages = model.inputs.at(-1)!;
    const text = ['north', 'east', 'badge'].flatMap(name => codes(reports(messages, name)[0].text)).join(' ');
    return new AIMessage(text);
  }]);
  const row = await runRecovery({ name: 'missing', variant: 'terms', model });
  assert.deepEqual(row.pending, ['badge']);
  assert.deepEqual(row.issued, ['east']);
  assert.ok(row.reportedNorth && row.reportedEast);
  assert.equal(row.exactReported, false);
  assert.equal(row.passed, false);
});
