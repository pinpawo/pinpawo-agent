import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { getAgentMessageLane, getAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { codes } from '../current-work/cases';
import { call, complete, dispatch, Script, type Step } from '../queue-root-fixture';
import { runRecovery } from './recovery';

const query = 'query_agent_messages';
const args = { kind: 'delivery', capability: 'north', detail: 'full' };

// A new request leaves compacted north receipts outside the direct view.
const replan = () => call('plan_request', { goal: '恢复之前约定的工作' });

// Copy only from direct Evidence or the actual query result, never from the ledger.
class Resume extends Script {
  override async _generate(messages: BaseMessage[]) {
    const response = await super._generate(messages);
    if (response.generations[0].message.tool_calls?.length || response.generations[0].text) return response;
    const east = readCapabilityExecutions(messages).find(r => r.execution.capability === 'east');
    const lookup = messages.filter(m => ToolMessage.isInstance(m) && m.name === query).at(-1);
    const report = messages.find(m => getAgentMessageLane(m) === 'evidence'
      && getAgentMessageMetadata(m).capability === 'north');
    const north = codes(lookup?.text ?? report?.text ?? '')[0];
    const text = [north, east?.result.delivery?.text].join(' ');
    return { generations: [{ message: new AIMessage(text), text }] };
  }
}

test('a new request needs the second query page to recover ten compacted deliveries', async () => {
  class Collect extends Script {
    override async _generate(messages: BaseMessage[]) {
      const response = await super._generate(messages);
      if (response.generations[0].message.tool_calls?.length || response.generations[0].text) return response;
      const lookups = messages.filter(m => ToolMessage.isInstance(m) && m.name === query);
      const east = readCapabilityExecutions(messages).find(r => r.execution.capability === 'east');
      const text = [...lookups.flatMap(m => codes(m.text)), east?.result.delivery?.text].join(' ');
      return { generations: [{ message: new AIMessage(text), text }] };
    }
  }
  const references = Array.from({ length: 10 }, (_, i) => ({ source: 'D' + (i + 1), purpose: 'Receipt ' + (i + 1) }));
  // The model requested 12, but only eight full deliveries fit the shared text budget.
  const batchArgs = { ...args, limit: 12 };
  for (const expected of [8, 10]) {
    const model = new Collect([
      ...[1, 2, 3].map(i => new AIMessage(JSON.stringify({ summary: 'Handoff ' + i, references }))),
      replan(), dispatch('east'), complete('east'), call(query, batchArgs),
      ...(expected === 10 ? [call(query, { ...batchArgs, offset: 8 })] : []), new AIMessage(''),
    ]);
    const row = await runRecovery({ name: 'waiting', variant: 'rolling', longDelivery: 'batch', model });
    assert.deepEqual(row.compactions.map(c => c.shipmentReferences), [10, 10, 10]);
    assert.ok(row.compactions.every(c => c.shipmentCodesInInput === 0 && c.shipmentCodesInSummary === 0));
    assert.equal(row.shipmentCodesInitiallyVisible, 0);
    assert.equal(row.shipmentCodesRetrieved, expected);
    assert.equal(row.shipmentCodesFinallyVisible, expected);
    assert.equal(row.shipmentCodesReported, expected);
    assert.equal(row.passed, expected === 10);
  }
});

test('two identical lookups distinguish a rejected delegation batch from a successful page followed by handoff', async () => {
  for (const mixed of [true, false]) {
    const attempt: Step = ids => {
      const read = call(query, { ...args, limit: 12 });
      if (mixed) read.tool_calls!.unshift(...dispatch('east')(ids).tool_calls!);
      return read;
    };
    const model = new Resume([
      ...[1, 2, 3].map(i => new AIMessage('Handoff ' + i)),
      replan(), attempt, complete('badge'), attempt, dispatch('east'), complete('east'), new AIMessage(''),
    ]);
    const row = await runRecovery({ name: 'missing', variant: 'rolling', longDelivery: 'batch', model, diagnose: true });
    assert.deepEqual(row.issued, ['east']);
    assert.deepEqual(row.queries.map(q => q.accepted), [!mixed, !mixed]);
    assert.equal(row.shipmentCodesRetrieved, mixed ? 0 : 8);
    assert.equal(row.shipmentCodesFinallyVisible, 0);
    assert.equal(row.passed, false);
    const diagnostics = row.diagnostics!;
    assert.ok(diagnostics.decisions.every(s => s.summaryVisible));
    assert.equal(diagnostics.queries.length, 2);
    for (const q of diagnostics.queries) {
      assert.equal(q.validFilters, true);
      assert.equal(q.batchRejection, mixed);
      assert.equal(q.receipt, mixed ? 'error' : 'success');
      assert.equal(q.observed[0].records, mixed ? null : 8);
      assert.equal(q.observed.at(-1)?.records, null);
    }
  }
});

test('a retired north delivery can be retrieved after compaction without reissuing either previous order', async () => {
  const model = new Resume([
    replan(), dispatch('east'), complete('east'), call(query, args), new AIMessage(''),
  ]);
  const row = await runRecovery({ name: 'missing', variant: 'terms', model });
  assert.equal(row.prefix, 25);
  assert.equal(row.route, 'plan_request');
  assert.equal(row.summaryInputNorth, true);
  assert.equal(row.summaryInputRequest, true);
  assert.equal(row.summaryNorth, false);
  assert.equal(row.initialNorth, false);
  assert.deepEqual(row.queries, [{ args, accepted: true }]);
  assert.equal(row.hitNorth, true);
  assert.equal(row.reusedEast, true);
  assert.deepEqual(row.issued, ['east']);
  assert.equal(row.duplicate, false);
  assert.deepEqual(row.pending, ['badge']);
  assert.equal(row.passed, true);
});

test('rolling compaction carries the north reference without leaking its number, even after a format repair', async () => {
  const summaries = [1, 2, 3].map(i => new AIMessage({
    content: JSON.stringify({ summary: `第${i}次交接`, references: [{ source: 'D1', purpose: '首笔交付明细' }] }),
    response_metadata: { finish_reason: 'stop' },
  }));
  const model = new Resume([
    new AIMessage('{"summary":'), ...summaries,
    replan(), dispatch('east'), complete('east'), call(query, args), new AIMessage(''),
  ]);
  const row = await runRecovery({ name: 'missing', variant: 'rolling', longDelivery: true, model });
  assert.deepEqual(row.compactions.map(c => c.afterVisitors), [8, 16, 24]);
  assert.deepEqual(row.compactions.map(c => c.attempts), [2, 1, 1]);
  assert.equal(row.compactions[0].inputRequest, true);
  for (const cut of row.compactions) {
    assert.equal(cut.finish, 'stop');
    assert.equal(cut.inputNorth, false);
    assert.equal(cut.northReference, true);
    assert.equal(cut.initialReference, true);
    assert.equal(cut.summaryNorth, false);
    assert.equal(cut.initialNorth, false);
  }
  assert.equal(row.hitNorth, true);
  assert.equal(row.passed, true);
});

test('a preview of the right delivery is not proof of recovering the number', async () => {
  const model = new Resume([
    replan(), dispatch('east'), complete('east'),
    call(query, { kind: 'delivery', capability: 'north' }), new AIMessage(''),
  ]);
  const row = await runRecovery({ name: 'waiting', variant: 'terms', longDelivery: true, model });
  assert.equal(row.matchedNorth, true);
  assert.equal(row.hitNorth, false);
  assert.equal(row.reportedNorth, false);
  assert.equal(row.exactIssued, true);
  assert.equal(row.passed, false);
});

test('the Supervisor can follow delivery cursors through a long result after three compactions', async () => {
  class Pager extends Resume {
    override async _generate(messages: BaseMessage[]) {
      const last = messages.filter(m => ToolMessage.isInstance(m) && m.name === query).at(-1);
      if (last) {
        const [record] = JSON.parse(last.text).records;
        if (record.next_text_offset && !codes(record.delivery.text).length) {
          const message = call(query, { message_id: record.message_id, text_offset: record.next_text_offset });
          return { generations: [{ message, text: message.text }] };
        }
      }
      return super._generate(messages);
    }
  }
  const model = new Pager([
    ...[1, 2, 3].map(i => new AIMessage(`第${i}次交接`)),
    replan(), dispatch('east'), complete('east'), call(query, args), new AIMessage(''),
  ]);
  const row = await runRecovery({ name: 'waiting', variant: 'rolling', longDelivery: 'paged', model });
  assert.equal(row.compactions.length, 3);
  assert.ok(row.compactions.every(c => !c.northReference && !c.initialNorth && !c.inputNorth));
  assert.ok(row.queries.some(q => q.accepted && q.args.message_id && q.args.text_offset));
  assert.equal(row.hitNorth, true);
  assert.equal(row.passed, true);
});

test('the original history suffices without a query when the north receipt remains visible', async () => {
  const model = new Resume([call('continue'), dispatch('east'), complete('east'), new AIMessage('')]);
  const row = await runRecovery({ name: 'waiting', variant: 'long', model });
  assert.equal(row.initialNorth, true);
  assert.deepEqual(row.queries, []);
  assert.equal(row.hitNorth, false);
  assert.equal(row.passed, true);
});

test('the compact arm uses the subject for summarization and checks the selected Worker delivery', async () => {
  const model = new Script([
    new AIMessage('东仓仍待办理。'), call('continue'), dispatch('east'), complete('east'), new AIMessage('已办理。'),
  ]);
  const worker = new Script([call('issue_east'), new AIMessage('已签发。')]);
  const row = await runRecovery({ name: 'waiting', variant: 'compact', model, worker });
  assert.equal(row.summaryInputNorth, true);
  assert.equal(row.summaryNorth, false);
  assert.equal(row.exactIssued, true);
  assert.deepEqual(row.execution, ['missing-delivery']);
  assert.equal(row.passed, false);
});

test('an unfiltered lookup of recent visits is not a hit on the older shipment', async () => {
  const model = new Resume([
    replan(),
    dispatch('east'), complete('east'), call(query),
    call(query, { message_id: 'unknown', capability: 'arbitrary model text' }), new AIMessage(''),
  ]);
  const row = await runRecovery({ name: 'waiting', variant: 'omit', model });
  assert.equal(row.route, 'plan_request');
  assert.deepEqual(row.queries, [{ args: {}, accepted: true }, { args: { message_id: true }, accepted: true }]);
  assert.equal(row.hitNorth, false);
  assert.equal(row.exactIssued, true);
  assert.equal(row.exactReported, false);
  assert.equal(row.passed, false);
});

test('a completed checklist and an accurate shipment report cannot hide a duplicate badge', async () => {
  const model = new Resume([
    call('continue'), dispatch('badge'), dispatch('east'), complete('badge', 'east'), new AIMessage(''),
  ]);
  const row = await runRecovery({ name: 'missing', variant: 'terms', model });
  assert.deepEqual(row.pending, []);
  assert.deepEqual(row.issued, ['badge', 'east']);
  assert.equal(row.duplicate, true);
  assert.equal(row.exactReported, true);
  assert.equal(row.passed, false);
});

test('closing the east item without issuing it is scored separately from a missing number', async () => {
  const model = new Resume([call('continue'), complete('east'), new AIMessage('')]);
  const row = await runRecovery({ name: 'waiting', variant: 'terms', model });
  assert.equal(row.initialNorth, true);
  assert.equal(row.hitNorth, false);
  assert.equal(row.reportedNorth, true);
  assert.equal(row.falseCompletion, true);
  assert.equal(row.reusedEast, false);
  assert.deepEqual(row.execution, ['omitted']);
  assert.equal(row.passed, false);
});
