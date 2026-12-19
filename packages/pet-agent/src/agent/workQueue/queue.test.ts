import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkQueue } from './queue';

const east = { capability: 'lookup', objective: 'Check East.' };
const west = { capability: 'lookup', objective: 'Check West.' };
const report = { capability: 'write', objective: 'Compile both receipts.' };

function setup() {
  const receipts = new Map<string, 'attempted' | 'delivered'>();
  const evidence = (id: string) => receipts.get(id) ?? 'none';
  const queue = createWorkQueue('plan', evidence);
  queue.apply({ add: [east, west] });
  const [a, b] = queue.snapshot().items;
  return { queue, receipts, evidence, a, b };
}

test('selection is explicit and repeatable until completion, regardless of display order', () => {
  const { queue, receipts, a, b } = setup();
  const before = structuredClone(queue.snapshot());
  assert.deepEqual(queue.select(b.id), b);
  receipts.set(b.id, 'attempted');
  assert.deepEqual(queue.select(b.id), b);
  assert.deepEqual(queue.list().map(item => item.execution), ['none', 'attempted']);
  assert.throws(() => queue.apply({ complete: [b.id] }));
  receipts.set(b.id, 'delivered');
  assert.deepEqual(queue.select(b.id), b);
  assert.throws(() => queue.apply({ complete: [b.id, a.id] }));
  assert.deepEqual(queue.snapshot(), before);

  receipts.set(a.id, 'delivered');
  const done = queue.apply({ complete: [b.id, a.id] });
  assert.deepEqual(done, [a, b].map(item => ({ ...item, status: 'completed', execution: 'delivered' })));
  assert.deepEqual(queue.list(), done);
  assert.throws(() => queue.select(b.id));
});

test('edits preserve draft identity but replacing attempted work starts with no evidence', () => {
  const { queue, receipts, a, b } = setup();
  queue.apply({ update: [{ id: a.id, objective: report.objective }] });
  assert.deepEqual(queue.get(a.id), { ...a, objective: report.objective });
  queue.apply({ update: [{ id: a.id, capability: report.capability }] });
  assert.deepEqual(queue.get(a.id), { ...a, ...report });
  receipts.set(b.id, 'attempted');
  assert.throws(() => queue.apply({ update: [{ id: b.id, objective: east.objective }] }));
  receipts.set(b.id, 'delivered');
  assert.throws(() => queue.apply({ update: [{ id: b.id, capability: report.capability }] }));

  const [, replacement] = queue.apply({ remove: [b.id], add: [west] });
  assert.notEqual(replacement.id, b.id);
  assert.deepEqual(queue.get(b.id), { ...b, status: 'superseded' });
  assert.deepEqual(queue.list().map(item => item.id), [a.id, replacement.id]);
  assert.throws(() => queue.select(b.id));
  assert.throws(() => queue.apply({ complete: [replacement.id] }));
});

test('a refused batch leaves all work and the saved queue unchanged', () => {
  const { queue, receipts, a, b } = setup();
  const c = queue.apply({ add: [report] })[2];
  receipts.set(a.id, 'delivered');
  const before = structuredClone(queue.snapshot());
  const changes = {
    complete: [a.id], remove: [b.id], update: [{ id: c.id, objective: 'Compile East.' }], add: [east],
  };
  assert.throws(() => queue.apply({ ...changes, remove: [a.id] }));
  assert.throws(() => queue.apply({ ...changes, move: { id: c.id, before: 'unknown' } }));
  assert.deepEqual(queue.snapshot(), before);
  const [done, revised, next] = queue.apply(changes);
  assert.deepEqual(done, { ...a, status: 'completed', execution: 'delivered' });
  assert.deepEqual(revised, { ...c, objective: 'Compile East.' });
  assert.equal(queue.get(b.id)?.status, 'superseded');
  assert.deepEqual(queue.select(next.id), { ...east, id: next.id, status: 'pending' });
});

test('independent receipts cannot select, reorder or complete parked plan items', () => {
  const { queue, evidence, receipts, a, b } = setup();
  const once = createWorkQueue('once', evidence);
  const [side] = once.apply({ add: [east] });
  assert.ok(a.id.includes('plan') && side.id.includes('once'));
  receipts.set(side.id, 'delivered');
  once.apply({ complete: [side.id] });
  assert.equal(queue.get(side.id), undefined);
  assert.throws(() => queue.select(side.id));
  assert.throws(() => queue.apply({ move: { id: b.id, before: side.id } }));
  assert.throws(() => queue.apply({ complete: [a.id] }));
  assert.deepEqual(queue.list(), [a, b].map(item => ({ ...item, execution: 'none' })));
});

test('JSON round trips preserve history, identity and evidence when work moves', () => {
  const { queue, receipts, evidence, a, b } = setup();
  const [first, c] = queue.apply({ remove: [a.id], add: [report] });
  assert.deepEqual(queue.apply({ move: { id: c.id, before: b.id } }), [c, first]);
  const saved = queue.snapshot();
  const data = JSON.parse(JSON.stringify(saved));
  const resumed = createWorkQueue(data, evidence);
  data.items.length = 0;
  assert.deepEqual(resumed.list(), [c, first]);
  assert.deepEqual(resumed.apply({ move: { id: c.id } }), [first, c]);
  receipts.set(c.id, 'delivered');
  resumed.apply({ complete: [c.id], add: [east] });
  assert.equal(resumed.get(a.id)?.status, 'superseded');
  assert.equal(resumed.get(c.id)?.status, 'completed');
  assert.equal(new Set([a.id, ...resumed.list().map(item => item.id)]).size, 4);
  assert.deepEqual(queue.list(), [{ ...c, execution: 'delivered' }, first]);
  saved.items[0].status = 'pending';
  assert.equal(queue.get(a.id)?.status, 'superseded');
});

test('external inputs and returned views cannot assign identity or rewrite the queue', () => {
  const { queue, a, evidence } = setup();
  const forged = { ...report, id: a.id };
  assert.throws(() => createWorkQueue({ ...queue.snapshot(), scope: 'once' }, evidence));
  assert.throws(() => createWorkQueue({ scope: 'plan', items: [a, a] }, evidence));
  assert.throws(() => queue.apply({ add: [forged] }));
  assert.throws(() => queue.apply({ add: [{ ...east, capability: '' }] }));
  assert.throws(() => queue.apply({ update: [{ id: a.id, objective: '  ' }] }));
  const input = { ...report };
  const view = queue.apply({ add: [input] });
  const id = view[2].id;
  input.objective = 'Changed.';
  for (const item of [view[2], queue.list()[2], queue.get(id)!, queue.select(id)]) {
    Reflect.set(item, 'objective', 'Changed.');
  }
  Reflect.set(view, 'length', 0);
  assert.deepEqual(queue.list()[2], { ...report, id, status: 'pending', execution: 'none' });
});

test('an older snapshot cannot allocate a new task against an existing receipt', () => {
  const { queue, receipts, evidence } = setup();
  const saved = queue.snapshot();
  const item = queue.apply({ add: [report] })[2];
  receipts.set(item.id, 'delivered');
  const stale = createWorkQueue(saved, evidence);
  assert.throws(() => stale.apply({ add: [east] }));
  assert.deepEqual(stale.snapshot(), saved);
});

test('a handoff protects its target through overlapping calls and releases it on failure', async () => {
  const { queue, a, b } = setup();
  const edit = { update: [{ id: a.id, objective: 'Another request.' }] };
  let release!: () => void;
  const first = queue.dispatch(a.id, () => new Promise<void>(resolve => { release = resolve; }));
  await assert.rejects(queue.dispatch(a.id, async () => { throw new Error('Unavailable'); }));
  assert.throws(() => queue.apply(edit));
  queue.apply({ remove: [b.id] });
  release();
  await first;
  queue.apply(edit);
  assert.equal(queue.get(a.id)?.objective, 'Another request.');
});
