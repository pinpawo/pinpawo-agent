import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { modelReceipt, nativeReport } from '../delegation-receipt';
import { events } from './worker-crossing';
import type { Recorded } from './supervisor-cut';

// Generate a separate fixture for the studies that replayed a report inside
// each receipt. Never change the live trace or rescore it as an archived run.
export function archivedHandoffFixture(dir: string, trace: string, replayRegistry = false) {
  const rows: (ReturnType<typeof events>[number] & { turn?: number; output?: { messages?: Recorded[] } })[] = events(dir, trace);
  const receipts = new Map<string, Recorded>();
  // The archived proof experiment presented the previous registration pairs
  // before the next briefing. Reconstruct only its synthetic Worker input.
  let earlier: Recorded[] = [];
  for (const row of rows) {
    if (replayRegistry && row.role === 'worker' && row.messages?.some(m => m.name === 'register_shipment')) {
      if (row.turn === 1) {
        earlier = row.messages.filter(m => m.lane === 'capability:registry');
      } else {
        const briefing = row.messages.findIndex(m => m.source === 'delegation_briefing');
        assert.ok(briefing > 0 && earlier.length);
        row.messages.splice(briefing, 0, ...earlier);
      }
    }
    for (const result of row.output?.messages ?? []) {
      if (result.name === 'delegate_capability' && result.id) receipts.set(result.id, result);
    }
    if (row.role !== 'root' || !row.messages?.some(m => m.lane === 'evidence')) continue;
    const history = row.messages;
    row.messages = history.filter(m => m.lane !== 'evidence').map(m => {
      if (m.name !== 'delegate_capability' || !m.id) return m;
      const report = nativeReport(history, m.delegationId);
      if (!report) return m;
      const result = receipts.get(m.id);
      assert.ok(result);
      const { delivery, ...ack } = modelReceipt(result);
      assert.deepEqual(modelReceipt(m), ack);
      assert.equal(delivery.text, report.content);
      assert.deepEqual({ ...m, content: result.content }, result);
      return result;
    });
  }
  const path = trace + '.fixture';
  writeFileSync(join(dir, path), rows.map(row => JSON.stringify(row)).join('\n'));
  return path;
}
