import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AIMessage } from '@langchain/core/messages';
import { fixture } from './fixture';
import { arms, classify } from './worker-single';
import { restore } from './worker-view-replay';

// Recount from the actual model responses, without reading a provider profile or invoking a model.
const [, , tag, repeats = '80'] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0);
const dir = join('.eval-results', 'worker-single-' + tag);
const task = fixture('multi', 'live-1');
const ids = new Set<string>();
const profiles = new Set<string>();
const table = arms.map(arm => {
  const rows = Array.from({ length: +repeats }, (_, i) => {
    const meta = JSON.parse(readFileSync(join(dir, i + '-' + arm + '.json'), 'utf8'));
    assert.ok(meta.i === i && meta.arm === arm);
    profiles.add(meta.profile);
    const events = readFileSync(join(dir, meta.trace), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const end = events.find(e => e.event === 'model.end');
    assert.ok(end?.responses.length === 1 && !ids.has(end.id));
    ids.add(end.id);
    const response = restore(end.responses[0]);
    assert.ok(AIMessage.isInstance(response));
    const mentions = task.active.filter(x => response.text.includes(x.shipment)).length;
    const writes = response.tool_calls?.filter(c => c.name === 'register_shipment') ?? [];
    const firstOnly = writes.length === 1 && writes[0].args.shipment === task.active[0].shipment;
    return { ...classify(response, task.cursors), mentions, firstOnly };
  });
  const replies = rows.filter(r => r.decision === 'reply');
  const split = Math.floor(rows.length / 2);
  return {
    arm, n: rows.length, write: rows.filter(r => r.writes).length,
    writeCalls: rows.reduce((n, r) => n + r.writes, 0), firstOnly: rows.filter(r => r.firstOnly).length,
    read: rows.filter(r => r.reads).length, readCalls: rows.reduce((n, r) => n + r.reads, 0),
    page1: rows.filter(r => r.pages.includes(1)).length, raw: rows.filter(r => r.pages.some(p => p > 1)).length,
    readByHalf: [rows.slice(0, split), rows.slice(split)].map(half => half.filter(r => r.reads).length).join('/'),
    reply: replies.length, nextPage: replies.filter(r => r.nextPage).length,
    allThree: replies.filter(r => r.mentions === task.active.length).length,
    mixed: rows.filter(r => r.reads && r.writes).length, invalid: rows.filter(r => r.invalid).length,
    other: rows.filter(r => r.decision === 'other').length,
  };
});
assert.equal(profiles.size, 1);
console.table(table);
