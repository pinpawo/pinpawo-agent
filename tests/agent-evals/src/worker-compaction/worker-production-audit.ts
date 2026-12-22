// Offline diagnostics only. A page read, a budget notice or a particular route never earns credit.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { events } from './worker-crossing';
import type { runViewRoot } from './worker-view-root';

type Row = ReturnType<typeof events>[number] & {
  turn?: number; name?: string; toolCallId?: string; output?: { content?: string };
};
type Result = Awaited<ReturnType<typeof runViewRoot>>;

function audit(log: Row[], result: Result) {
  const measured = log.filter(e => e.turn !== 1);
  const requests = new Map(measured.filter(e => e.role === 'worker').map(e => [e.id, e]));
  const calls = new Map<string, Row>();
  const reads = new Map<string, Row>();
  const seen = new Set<number>();
  if ('priorWrites' in result) {
    for (let page = 1; page <= 11; page++) if (page !== result.targetPage) seen.add(page);
  }
  const required = 'revision' in result ? result.revision.required : [];
  const receipts = result.effects.map(e => e.receipt);
  const complete = new Set(result.effects.map(e => e.shipment)).size === 3;
  let visible = Infinity;
  let rereads = 0;
  let withSummary = 0;
  let afterReceipts = 0;
  for (const e of measured) {
    if (e.role === 'root' && complete && visible === Infinity) {
      const deliveries = e.messages?.filter(m => m.name === 'delegate_capability' && m.type === 'tool') ?? [];
      if ([...receipts, ...required].every(value => deliveries.some(m => m.content.includes(value)))) visible = e.seq;
    }
    const request = requests.get(e.id);
    if (e.event === 'model.end' && request) {
      for (const call of e.responses?.[0].tool_calls ?? []) {
        if (call.name === 'read_manifest' && call.id) calls.set(call.id, request);
      }
    }
    if (e.event === 'tool.start' && e.name === 'read_manifest') {
      const input = calls.get(e.toolCallId!);
      assert.ok(input);
      reads.set(e.id, input);
    }
    if (e.event !== 'tool.end' || !reads.has(e.id)) continue;
    const page = e.output?.content?.match(/第 (\d+) 页/);
    if (!page) continue; // Invalid attachment.
    if (seen.has(+page[1])) {
      const input = reads.get(e.id)!;
      rereads++;
      if (input.messages?.some(m => m.source === 'worker_summary')) withSummary++;
      if (input.seq > visible) afterReceipts++;
    }
    seen.add(+page[1]);
  }
  assert.equal(rereads, result.rereads);
  const summary = [...requests.values()].some(e => e.messages?.some(m => m.source === 'worker_summary'));
  return { noWorker: +!requests.size, summaryCases: +summary, rereads, withSummary, afterReceipts };
}

const tags = process.argv.slice(2);
const pairs = new Map<string, Map<string, ReturnType<typeof audit>>>();
for (const tag of tags) {
  assert.match(tag, /^[a-z0-9_-]+$/i);
  const dir = join('.eval-results', 'worker-view-' + tag);
  const rows = readdirSync(dir).filter(f => f.endsWith('.json')).sort().map(file => {
    const { key, trace, result, arm, mode, profile, limits } = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    const row = audit(events(dir, trace), result);
    if (mode) {
      const id = JSON.stringify([mode, profile, limits, result.seed, result.objective, result.revision]);
      const pair = pairs.get(id) ?? new Map<string, ReturnType<typeof audit>>();
      assert.ok(!pair.has(arm), 'Duplicate sample ' + key);
      pair.set(arm, row);
      pairs.set(id, pair);
    }
    return { key, ...row };
  });
  assert.ok(rows.length);
  console.table(rows);
}

// A direct answer or an early stop can hide all rereads. Keep the overall
// report intact and compare exposure only for pairs that reached a Worker.
if (pairs.size && tags.length === 2) {
  const totals = { bothWorkers: 0, mainRereads: 0, prRereads: 0, fewer: 0, same: 0, more: 0 };
  for (const pair of pairs.values()) {
    const main = pair.get('main');
    const pr = pair.get('pr');
    assert.ok(main && pr, 'Expected paired main and PR trials with the same budget, profile and task');
    if (main.noWorker || pr.noWorker) continue;
    totals.bothWorkers++;
    totals.mainRereads += main.rereads;
    totals.prRereads += pr.rereads;
    if (pr.rereads < main.rereads) totals.fewer++;
    else if (pr.rereads === main.rereads) totals.same++;
    else totals.more++;
  }
  console.table([totals]);
}
