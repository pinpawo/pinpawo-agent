import assert from 'node:assert/strict';
import { nativeReport } from '../delegation-receipt';
import { fixture } from './fixture';
import type { events } from './worker-crossing';
import type { runViewRoot } from './worker-view-root';

type Event = ReturnType<typeof events>[number] & {
  turn?: number; name?: string; toolCallId?: string; output?: { name?: string; content?: string };
};
type Result = Awaited<ReturnType<typeof runViewRoot>>;

// Diagnostic only. Require receipts for the actual current shipments in the
// Supervisor's deliveries, not an intention, a queue state or a future write.
export function observeIdentity(scenario: string, result: Result, log: Event[]) {
  const task = fixture('multi', result.seed);
  const revision = scenario === 'gap' || scenario === 'correction' ? task.reviseEvidence(scenario) : null;
  const requests = new Map<string, Event>();
  const calls = new Map<string, Event>();
  const reads = new Map<string, Event>();
  const receipts = new Set<string>();
  const workers = new Set<string>();
  const extra = new Set<string>();
  const seen = new Set<number>();
  // runViewRoot verifies all 11 pages before publishing the new version.
  if ('priorWrites' in result) {
    for (let page = 1; page <= 11; page++) if (page !== revision?.page) seen.add(page);
  }
  let visible = false;
  let summary = false;
  let raw = false;
  let withSummary = 0;
  let rereads = 0;
  let afterDelivery = 0;
  for (const e of log) {
    if (e.event === 'tool.end' && e.output?.name === 'register_shipment') {
      for (const id of e.output.content?.match(/REC-[A-F0-9]{8}/g) ?? []) receipts.add(id);
    }
    if (e.turn === 1) continue;
    if (e.role === 'root' && e.messages?.some(m => m.id?.startsWith('supervisor-context:'))) {
      // A rejected mixed batch also returns a tool message with this name,
      // but has no delegation identity or delivery and may contain plain text.
      const history = e.messages;
      const text = history.filter(m => m.name === 'delegate_capability' && m.type === 'tool' && m.delegationId)
        .map(m => nativeReport(history, m.delegationId)?.content ?? JSON.parse(m.content).delivery?.text ?? '').join('\n');
      visible = task.active.every(({ shipment, seal }) => text.includes(shipment) && text.includes(seal)
        && result.effects.some(r => r.shipment === shipment && receipts.has(r.receipt) && text.includes(r.receipt)))
        && (revision?.required ?? []).every(id => text.includes(id));
    }
    if (e.role === 'worker' && e.messages) {
      const id = e.messages.find(m => m.source === 'delegation_briefing')?.delegationId;
      assert.ok(id);
      if (!workers.size) {
        summary = e.messages.some(m => m.source === 'worker_summary');
        raw = e.messages.filter(m => m.name === 'read_manifest').length === 11;
      }
      if (!workers.has(id) && visible) extra.add(id);
      workers.add(id);
      requests.set(e.id, e);
    }
    const request = requests.get(e.id);
    if (request && e.event === 'model.end') {
      for (const call of e.responses?.[0].tool_calls ?? []) {
        if (call.id && call.name === 'read_manifest') calls.set(call.id, request);
      }
    }
    if (e.event === 'tool.start' && e.name === 'read_manifest') {
      const input = calls.get(e.toolCallId!);
      assert.ok(input);
      reads.set(e.id, input);
    }
    if (e.event !== 'tool.end' || !reads.has(e.id)) continue;
    const page = Number(e.output?.content?.match(/第 (\d+) 页/)?.[1]);
    if (!page) continue;
    const messages = reads.get(e.id)!.messages!;
    if (seen.has(page)) {
      rereads++;
      if (messages.some(m => m.source === 'worker_summary')) withSummary++;
      if (messages.some(m => m.delegationId && extra.has(m.delegationId) && m.source === 'delegation_briefing')) afterDelivery++;
    }
    seen.add(page);
  }
  assert.equal(rereads, result.rereads);
  return { workers: workers.size, raw, summary, rereads, withSummary, afterDelivery, extra: [...extra] };
}
