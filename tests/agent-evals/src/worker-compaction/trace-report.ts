// Diagnostics only. Ground each registration in its tool result before looking
// up the model request. A call proposed in model output need not have executed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { probeCarry } from './carry-replay';

type Result = Awaited<ReturnType<typeof probeCarry>>;
type Message = { content: string; tool_calls?: { id: string; name: string; args: unknown }[] };
type Event = {
  seq: number; event: string; id: string; turn: number; role: string; sample: string; reusedFrom?: string;
  messages: Message[]; responses: Message[]; name: string; input: string; toolCallId: string; output: Message;
};
const [, , tag, repeat = '6'] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeat) && +repeat > 0);
const dir = join('.eval-results', 'worker-facts-' + tag);
const load = (key: string): { trace: string; result: Result } =>
  JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
const text = (e: Event) => e.messages.map(m => m.content).join('\n');

function inspect(key: string) {
  const { trace, result } = load(key);
  const rows: Event[] = readFileSync(join(dir, trace), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows[0].sample, key);
  assert.equal(rows.at(-1)?.event, 'sample.end');
  const prior = result.effects.slice(0, result.initialWrites);
  const workers = rows.filter(e => e.event === 'model.start' && e.role === 'worker' && e.turn === 2);
  const summaries = rows.filter(e => e.event === 'model.start' && e.role === 'summary');
  const recaps = summaries.filter(e => e.turn === 2);
  const ends = new Map(rows.filter(e => e.event.endsWith('.end')).map(e => [e.id, e]));
  const reused = rows[0].reusedFrom;
  if (reused) assert.equal(load(reused).result.summary, result.summary);
  assert.ok([...summaries, ...workers].every(e => ends.has(e.id)));
  const issues = rows.filter(e => e.event === 'tool.start' && e.name === 'register_shipment' && e.turn === 2);
  // Match by receipt, even if tools from the same model response finish out of order.
  const actual = new Map<string, string>();
  for (const tool of issues) {
    const receipt = ends.get(tool.id)?.output.content.match(/REC-[A-F0-9]+/)?.[0];
    if (!receipt) continue;
    const { shipment } = JSON.parse(tool.input);
    const inputs = workers.filter(w => w.seq < tool.seq && ends.get(w.id)!.responses.some(m =>
      m.tool_calls?.some(c => c.id === tool.toolCallId && c.name === tool.name)));
    assert.equal(inputs.length, 1);
    const request = inputs[0];
    const call = ends.get(request.id)!.responses.flatMap(m => m.tool_calls ?? []).find(c => c.id === tool.toolCallId);
    assert.deepEqual(call?.args, JSON.parse(tool.input));
    const original = result.effects.find(e => e.shipment === shipment);
    if (original && original.receipt !== receipt) {
      console.log(key, 'duplicate', shipment, 'request', request.seq, 'tool', tool.seq,
        'old receipt visible', text(request).includes(original.receipt),
        'earlier recap inputs', recaps.filter(e => e.seq < request.seq).map(e => e.seq));
    }
    actual.set(receipt, shipment);
  }
  assert.deepEqual(actual, new Map(result.effects.slice(result.initialWrites).map(e => [e.receipt, e.shipment])));
  const hits = (e: Event) => prior.filter(p => text(e).includes(p.receipt)).length;
  return { passed: +result.passed, repeated: +!!result.duplicates.length, extra: result.duplicates.length,
    missed: +!!result.missing.length, noDelivery: +(result.secondStatus !== 'interrupted' && !result.answer),
    workers: workers.length, allPriorVisible: workers.filter(e => hits(e) === prior.length).length,
    inheritedSummary: workers.filter(e => e.messages.some(m => m.content === result.summary)).length,
    summaries: summaries.length, recaps: recaps.length, recappedSamples: +!!recaps.length,
    recapWithSummary: recaps.filter(e => text(e).includes(result.summary)).length,
    recapWithReceiptId: recaps.filter(e => hits(e) > 0).length };
}

for (const scenario of ['partial', 'late', 'done']) {
  const totals: Record<string, number> = {};
  for (let i = 0; i < +repeat; i++) {
    for (const [field, n] of Object.entries(inspect(i + '-direct-' + scenario))) totals[field] = (totals[field] ?? 0) + n;
  }
  console.log(scenario, JSON.stringify(totals));
}
