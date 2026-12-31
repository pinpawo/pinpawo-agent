import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildRunSupervisorAgentSystemPrompt } from '../../../../packages/pet-agent/src/agent/orchestrator/prompts/runSupervisorAgent';
import type { Arm } from './budget';
import { deliveryFixture, type DeliveryCase } from './delivery-fixture';
import type { Event } from './recheck-audit';
import { comparisonText, modelReceipt, nativeReport } from '../delegation-receipt';

// Stop at the first live decision. Later reads, writes and choices are outcomes.
export async function auditDelivery(events: Event[], arm: Arm, scenario: DeliveryCase, seed: string) {
  const first = events.find(e => e.event === 'model.start' && e.role === 'root' &&
    e.messages?.filter(m => m.name === 'delegate_capability' && m.delegationId).length === 2);
  assert.ok(first?.messages);
  const setup = events.filter(e => e.seq < first.seq);
  const [system, context] = first.messages;
  const blocks: unknown = system.content;
  assert.equal(Array.isArray(blocks) ? blocks.map(b => b.text).join('') : blocks, buildRunSupervisorAgentSystemPrompt());
  assert.ok(context.content.startsWith('<capability_routing_manifest'), 'Unexpected stage guidance');

  // Rebuild the independent ledger from the actual tool exchanges, before
  // secondDelivery publishes any correction to the last attachment.
  const f = deliveryFixture(scenario, seed, arm);
  const starts = new Map(setup.filter(e => e.event === 'tool.start').map(e => [e.id, e]));
  const facts = [];
  for (const { id, output } of setup) {
    if (output?.name !== 'read_manifest' && output?.name !== 'register_shipment') continue;
    const start = starts.get(id);
    assert.equal(start?.name, output.name);
    const args = JSON.parse(start!.input!);
    const value = output.name === 'read_manifest'
      ? await f.task.tools[0].invoke(args) : await f.task.tools[1].invoke(args);
    assert.equal(value, output.content);
    facts.push([output.name, args, output.content]);
  }
  const { visits, effects } = f.task.score('');
  assert.deepEqual(visits, f.task.cursors.map((_, i) => i + 1));
  assert.deepEqual(effects.map(e => e.shipment), f.task.active.map(x => x.shipment));
  const expected = [f.firstDelivery(), f.secondDelivery()];
  const { lastSeal } = f.score('');
  assert.equal(JSON.stringify(facts).includes(lastSeal), scenario !== 'correction');
  assert.equal(JSON.stringify(first.messages).includes(lastSeal), scenario === 'sources' || scenario === 'optional');

  const summaries = setup.filter(e => e.event === 'model.start' && e.role === 'summary');
  assert.equal(summaries.length, 1);
  const summary = setup.find(e => e.event === 'model.end' && e.id === summaries[0].id)?.responses;
  assert.equal(summary?.[0].content, expected[0]);
  const returns = setup.flatMap(e => e.output?.messages ?? []).filter(m => m.name === 'delegate_capability');
  assert.equal(returns.length, 2);
  const deliveries = first.messages.filter(m => m.name === 'delegate_capability' && m.type === 'tool');
  const reports = deliveries.map(m => nativeReport(first.messages!, m.delegationId));
  assert.equal(deliveries.length, 2);
  for (const [i, receipt] of deliveries.entries()) {
    const { delivery, ...ack } = modelReceipt(returns[i]);
    assert.equal(delivery.text, expected[i]);
    assert.equal(reports[i]?.content, delivery.text);
    assert.deepEqual(modelReceipt(receipt), ack);
  }

  // Keep every model input through this decision, including the private
  // summary request. Only the checked second delivery text may differ by arm.
  const inputs = [...setup, first].filter(e => e.event === 'model.start').map(e => [e.role, e.messages!.map(m => {
    if (m === reports[1]) return { ...m, content: '<delivery>' };
    if (m.type !== 'tool' || m.name !== 'delegate_capability') return m;
    const content = JSON.parse(comparisonText(m));
    return { ...m, content };
  })]);
  const item = JSON.parse(first.messages.find(m => m.name === 'update_plan' && m.type === 'tool')!.content).items[0].id;
  const ids = new Set(['id', 'tool_call_id', 'delegationId', 'runId']);
  const raw = JSON.stringify([facts, summary, inputs], (key, value) => ids.has(key) ? undefined : value)
    .replaceAll(item, '<item>');
  return { digest: createHash('sha256').update(raw).digest('hex'), firstSeq: first.seq, lastSeal };
}
