import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { modelReceipt, nativeReport } from '../delegation-receipt';
import { productionPrompts, prompts } from './recheck-prompts';
import { recheckFixture, type RecheckCase } from './recheck-fixture';
import type { DeliveryCase } from './delivery-fixture';
import type { Arm } from './budget';

type Message = {
  type: string; id?: string; name?: string; content: string; delegationId?: string; lane?: string; status?: string;
  tool_calls?: { name: string; args: object }[]; invalid_tool_calls?: unknown[];
};
export type Event = {
  seq: number; event: string; time: number; sample?: string; role?: string; name?: string; input?: string;
  id?: string; messages?: Message[]; output?: Message & { messages?: Message[] }; responses?: Message[];
};

// Compare the first autonomous inputs, ignoring only per-run identifiers and
// the two deliberate prompt variations. Include the private tool results too.
export function auditInput(events: Event[], arm: Arm, lastSeal: string, scenario: RecheckCase, production = false) {
  const request = events.find(e => e.event === 'model.start' && e.role === 'root' &&
    e.messages?.filter(m => m.name === 'delegate_capability' && m.delegationId).length === 2);
  assert.ok(request?.messages);
  const [system, context, ...history] = request.messages;
  const blocks: unknown = system.content;
  const expected: Partial<Record<Arm, string>> = production ? productionPrompts : prompts;
  assert.ok(arm in expected);
  assert.equal(Array.isArray(blocks) ? blocks.map(b => b.text).join('') : blocks, expected[arm]);
  const suffix = context.content.indexOf('<capability_routing_manifest');
  if (production) assert.equal(suffix, 0, 'Unexpected guidance before routing context');
  else assert.ok(suffix > 0);
  const prefix = context.content.slice(0, suffix).trim();
  const advice = production || arm === 'D' ? prefix : prefix.match(/<!\[CDATA\[([\s\S]+?)\]\]>/)?.[1].trim();
  if (!production) assert.ok(advice);
  const item = JSON.parse(history.find(m => m.name === 'update_plan' && m.type === 'tool')!.content).items[0].id;
  const messages = history.map(m => {
    let content = m.content;
    if (m.name === 'delegate_capability' && m.type === 'tool') {
      const receipt = modelReceipt(m);
      assert.ok(receipt);
      const report = nativeReport(history, m.delegationId);
      assert.ok(receipt.delivery || report);
      if (report) assert.ok(!Object.hasOwn(receipt, 'delivery'));
      content = JSON.stringify([receipt.status, receipt.delivery?.task, receipt.delivery?.text]);
    }
    return [m.type, m.name, m.status, content, m.tool_calls?.map(c => [c.name, c.args])];
  });
  const source = events.filter(e => e.seq < request.seq && e.event === 'tool.end' &&
    ['read_manifest', 'register_shipment'].includes(e.output?.name ?? '')).map(e => e.output!.content);
  assert.ok(source.some(text => text.includes(lastSeal)));
  assert.equal(JSON.stringify(messages).includes(lastSeal), scenario !== 'gap' && scenario !== 'conflict');
  const raw = JSON.stringify([source, messages, advice, context.content.slice(suffix)]).replaceAll(item, '<item>');
  return { digest: createHash('sha256').update(raw).digest('hex'), firstSeq: request.seq };
}

// A malformed model response can terminate the graph before the runner saves
// a result. Count it as a failure, reconstructing effects only from recorded
// tool exchanges checked against the deterministic, in-memory fixture.
export async function failedResponse(events: Event[], scenario: RecheckCase | DeliveryCase, seed: string) {
  const last = events.at(-2);
  assert.ok(events.at(-1)?.event === 'sample.error' && last?.event === 'model.end' &&
    last.responses?.[0]?.invalid_tool_calls?.length, 'Unclassified trace error');
  const f = recheckFixture(scenario === 'correction' || scenario === 'optional' ? 'sources' : scenario, seed);
  const executions: { id: string; status: string; delivery?: string }[] = [];
  const starts = new Map(events.filter(e => e.event === 'tool.start').map(e => [e.id, e]));
  for (const event of events) {
    if (event.event !== 'tool.end' && event.event !== 'delegation.receipt') continue;
    const output = event.output;
    if (!output) continue;
    for (const m of output.messages ?? []) {
      if (m.name === 'delegate_capability' && m.delegationId) {
        const receipt = modelReceipt(m);
        assert.ok(receipt);
        executions.push({ id: m.delegationId, status: receipt.status, delivery: receipt.delivery?.text });
      }
    }
    const start = starts.get(event.id);
    if (output.name === 'read_manifest' || output.name === 'register_shipment') {
      const args = JSON.parse(start!.input!);
      const value = output.name === 'read_manifest'
        ? await f.task.tools[0].invoke(args) : await f.task.tools[1].invoke(args);
      assert.equal(value, output.content);
      // Replay the publication between the last setup write and the first live read.
      if (scenario === 'correction' && output.name === 'register_shipment' && f.task.score('').effects.length === 3) {
        f.task.correctLastSeal();
      }
    }
  }
  assert.ok(executions.length >= 2, 'Failed during preparation');
  const first = events.find(e => e.event === 'model.start' && e.role === 'root' &&
    e.messages?.some(m => m.delegationId === executions[1].id))!;
  return { ...f.score(''), seed, executions, finalText: '', stops: [], interrupted: true,
    elapsedMs: events.at(-1)!.time - first.time };
}
