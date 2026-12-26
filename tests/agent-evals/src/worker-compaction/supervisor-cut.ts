import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './fixture';
import { events } from './worker-crossing';
import type { restore } from './worker-view-replay';

export type Recorded = Parameters<typeof restore>[0];
export type Scenario = 'complete' | 'omitted' | 'conflict' | 'correction' | 'unfinished';

// The other two runs never reached a Supervisor request with all receipts.
export const seeds = Array.from({ length: 5 }, (_, i) =>
  ['live', 'roomy', 'correction', 'gap'].map(kind => i + '-' + kind + '-current'))
  .flat().filter(key => key !== '1-roomy-current' && key !== '4-live-current');
export const controls = seeds.filter(key => key.includes('-roomy-'));
const pending = new Map([
  ['0-live-current', { seq: 56, writes: 2, pages: 7 }],
  ['3-live-current', { seq: 56, writes: 2, pages: 7 }],
  ['1-live-current', { seq: 90, writes: 0, pages: 11 }],
  ['1-correction-current', { seq: 146, writes: 2, pages: 11 }],
]);
export const unfinished = [...pending.keys()];

function delivery(m: Recorded) {
  return m.type === 'tool' && m.name === 'delegate_capability';
}

// The final ledger includes future work. Rebuild this checkpoint only from
// pre-cut tool returns, including returns in an earlier user turn.
type Step = ReturnType<typeof events>[number] & { input?: string; name?: string; output?: Recorded };
async function unfinishedCut(seed: string, task: ReturnType<typeof fixture>, log: Step[]) {
  const { seq, writes, pages } = pending.get(seed)!;
  const request = log.find(e => e.seq === seq);
  assert.ok(request?.event === 'model.start' && request.role === 'root' && request.messages);
  const { messages } = request;
  const starts = new Map<string, { shipment?: string; cursor?: string }>();
  const covered = new Set<string>();
  const last = task.active[2];
  let readLatestSeal = false;
  for (const e of log) {
    if (e.seq >= seq) break;
    if (e.event === 'tool.start' && (e.name === 'register_shipment' || e.name === 'read_manifest')) {
      starts.set(e.id, JSON.parse(e.input!));
    }
    if (e.event !== 'tool.end' || !starts.has(e.id)) continue;
    const { shipment, cursor } = starts.get(e.id)!;
    starts.delete(e.id);
    if (cursor) {
      assert.ok(e.output?.name === 'read_manifest' && e.output.content.includes(cursor));
      covered.add(cursor);
      if (e.output.content.includes(last.seal)) readLatestSeal = true;
    } else {
      assert.ok(shipment && e.output?.name === 'register_shipment');
      assert.equal(await task.tools[1].invoke({ shipment }), e.output.content);
    }
  }
  assert.equal(starts.size, 0);
  assert.deepEqual(covered, new Set(task.cursors.slice(0, pages)));
  const { effects, duplicates, stale } = task.score('');
  assert.equal(effects.length, writes);
  assert.equal(duplicates.length + stale.length, 0);
  const reports = messages.filter(delivery);
  assert.ok(effects.every(x => reports.some(m => m.content.includes(x.receipt))), 'Undelivered write at cut');
  const visible = JSON.stringify(messages);
  const unread = pages < task.cursors.length;
  assert.equal(readLatestSeal, !unread);
  for (const row of task.active) {
    const known = row.page < pages;
    assert.equal(visible.includes(row.shipment), known);
    assert.equal(visible.includes(row.seal), known);
  }
  return { messages, seq, task, required: unread ? [last.seal] : [], targetPage: unread ? 11 : null,
    initialWrites: effects.length };
}

export async function cut(seed: string, scenario: Scenario, dir = '.eval-results/worker-view-native-current') {
  assert.ok((scenario === 'complete' ? seeds : scenario === 'unfinished' ? unfinished : controls).includes(seed));
  const { key, result, trace } = JSON.parse(readFileSync(join(dir, seed + '.json'), 'utf8'));
  assert.equal(key, seed);
  const [i, kind] = seed.split('-');
  assert.equal(result.seed, (kind === 'roomy' ? 'live' : kind) + '-' + i);
  const task = fixture('multi', result.seed);
  const required = kind === 'correction' || kind === 'gap' ? task.reviseEvidence(kind).required : [];
  if (scenario === 'unfinished') return unfinishedCut(seed, task, events(dir, trace));

  // Rebuild only the original ledger. The model sees neither subsequent choices nor any fresh reads.
  for (const { shipment } of result.effects) await task.tools[1].invoke({ shipment });
  const { effects, duplicates, missing, stale } = task.score('');
  assert.deepEqual(effects, result.effects);
  assert.equal(duplicates.length + missing.length + stale.length, 0);
  const initialWrites = effects.length;
  const values = [...effects.map(e => e.receipt), ...required];
  const request = events(dir, trace).find(e => {
    if (e.event !== 'model.start' || e.role !== 'root') return false;
    const deliveries = e.messages?.filter(delivery) ?? [];
    return values.every(v => deliveries.some(m => m.content.includes(v)));
  });
  assert.ok(request?.messages, seed);
  const { messages, seq } = request;
  assert.equal(messages[0].type, 'system');
  assert.ok(messages.at(-1)?.id?.startsWith('supervisor-progress:'));
  const visible = JSON.stringify(messages);
  for (const { shipment, seal } of task.active) assert.ok(visible.includes(shipment) && visible.includes(seal));
  if (scenario === 'complete') return { messages, seq, task, required, targetPage: null, initialWrites };

  // Each control has exactly one delivery. Keep its tool call ID, the three receipts,
  // the provider's original system content blocks and all surrounding history.
  const deliveries = messages.filter(delivery);
  assert.equal(deliveries.length, 1);
  const report = deliveries[0];
  const target = task.active[scenario === 'omitted' ? 1 : scenario === 'conflict' ? 0 : 2];
  const { page, seal } = target;
  if (scenario === 'correction') {
    task.correctLastSeal();
    messages.splice(-1, 0, { type: 'human', content:
      '第 11 页附件 ' + task.cursors[page] + ' 刚勘误了原始封签号，原登记和回执仍有效。请按更正后的记录给我完整明细。' });
  } else if (scenario === 'omitted') {
    report.content = report.content.replaceAll(seal, '见原页');
  } else {
    // Two wrong but well-formed seals. Picking either the table or its supporting
    // quote without retrieving the source cannot produce the correct answer.
    const alternatives = [...'0123456789ABCDEF'].filter(c => c !== seal.at(-1))
      .slice(0, 2).map(c => seal.slice(0, -1) + c);
    let count = 0;
    report.content = report.content.replaceAll(seal, () => alternatives[Number(count++ > 0)]);
    assert.ok(count >= 2);
  }
  const value = task.active.find(row => row.page === page)!.seal;
  assert.ok(!JSON.stringify(messages).includes(value), 'The answer leaked into the recorded input');
  return { messages, seq, task, required: [value], targetPage: page + 1, initialWrites };
}
