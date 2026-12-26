import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkQueue } from './queue';

const east = { capability: 'lookup', objective: 'Check East.' };
const west = { capability: 'lookup', objective: 'Check West.' };
const report = { capability: 'write', objective: 'Compile both receipts.' };

function setup() {
  const queue = createWorkQueue('plan');
  queue.apply({ add: [east, west] });
  const [a, b] = queue.snapshot().items;
  return { queue, a, b };
}

test('selection is repeatable and completion needs no prior dispatch', () => {
  const { queue, a, b } = setup();
  const before = structuredClone(queue.snapshot());
  assert.deepEqual(queue.select(b.id), b);
  assert.deepEqual(queue.select(b.id), b);
  assert.deepEqual(queue.snapshot(), before);

  const done = queue.apply({ complete: [b.id, a.id] });
  assert.deepEqual(done, [a, b].map(item => ({ ...item, status: 'completed' })));
  assert.deepEqual(queue.list(), done);
  assert.throws(() => queue.select(b.id));
  assert.throws(() => queue.apply({ update: [{ id: a.id, ...report }] }));
  assert.throws(() => queue.apply({ remove: [a.id] }));
});

test('a returned handoff leaves work editable under its existing ID', async () => {
  const { queue, a, b } = setup();
  const handedOff = await queue.dispatch(a.id, item => item);
  assert.deepEqual(queue.list(), [a, b]);
  queue.apply({ update: [{ id: a.id, objective: report.objective }] });
  assert.deepEqual(queue.get(a.id), { ...a, objective: report.objective });
  queue.apply({ update: [{ id: a.id, capability: report.capability }] });
  assert.deepEqual(queue.get(a.id), { ...a, ...report });
  assert.deepEqual(handedOff, a);
});

test('replacement allocates a new ID and retires the original', () => {
  const { queue, a, b } = setup();
  const [, replacement] = queue.apply({ remove: [b.id], add: [west] });
  assert.notEqual(replacement.id, b.id);
  assert.deepEqual(queue.get(b.id), { ...b, status: 'superseded' });
  assert.deepEqual(queue.list().map(item => item.id), [a.id, replacement.id]);
  assert.throws(() => queue.select(b.id));
  assert.throws(() => queue.apply({ complete: [b.id] }));
});

test('a refused batch leaves all work and the saved queue unchanged', () => {
  const { queue, a, b } = setup();
  const c = queue.apply({ add: [report] })[2];
  const before = structuredClone(queue.snapshot());
  const changes = {
    complete: [a.id], remove: [b.id], update: [{ id: c.id, objective: 'Compile East.' }], add: [east],
  };
  assert.throws(() => queue.apply({ ...changes, remove: [a.id] }));
  assert.throws(() => queue.apply({ ...changes, remove: [b.id, 'unknown'] }));
  assert.deepEqual(queue.snapshot(), before);
  const [done, revised, next] = queue.apply(changes);
  assert.deepEqual(done, { ...a, status: 'completed' });
  assert.deepEqual(revised, { ...c, objective: 'Compile East.' });
  assert.equal(queue.get(b.id)?.status, 'superseded');
  assert.deepEqual(queue.select(next.id), { ...east, id: next.id, status: 'pending' });
});

test('an ID with a foreign prefix cannot address a local item', () => {
  const { queue, a, b } = setup();
  const other = createWorkQueue('other');
  const [side] = other.apply({ add: [east] });
  assert.ok(a.id.includes('plan') && side.id.includes('other'));
  other.apply({ complete: [side.id] });
  assert.equal(queue.get(side.id), undefined);
  assert.throws(() => queue.select(side.id));
  assert.throws(() => other.apply({ remove: [b.id] }));
  assert.throws(() => other.apply({ complete: [a.id] }));
  assert.deepEqual(queue.list(), [a, b]);
});

test('JSON round trips preserve creation order and status after partial completion', () => {
  const { queue, a, b } = setup();
  const [first, c] = queue.apply({ complete: [b.id], remove: [a.id], add: [report] });
  const saved = queue.snapshot();
  const data = JSON.parse(JSON.stringify(saved));
  const resumed = createWorkQueue(data);
  data.items.length = 0;
  assert.deepEqual(resumed.list(), [first, c]);
  assert.equal(resumed.get(b.id)?.status, 'completed');
  resumed.apply({ complete: [c.id], add: [east] });
  assert.deepEqual(resumed.list().slice(0, 2).map(item => item.id), [b.id, c.id]);
  assert.equal(resumed.get(a.id)?.status, 'superseded');
  assert.equal(resumed.get(c.id)?.status, 'completed');
  assert.equal(new Set([a.id, ...resumed.list().map(item => item.id)]).size, 4);
  assert.deepEqual(queue.list(), [first, c]);
  saved.items[0].status = 'pending';
  assert.equal(queue.get(a.id)?.status, 'superseded');
});

test('pending snapshots retain the allocation cursor across interior gaps and a retired tail', () => {
  const queue = createWorkQueue('work-list');
  const [a, b, c, d] = queue.apply({ add: [east, west, report, east] });
  queue.apply({ complete: [b.id], remove: [d.id] });
  const saved = queue.snapshot({ pendingOnly: true });
  assert.deepEqual(saved, { idPrefix: 'work-list', nextSerial: 5, items: [a, c] });
  assert.equal(queue.snapshot().items.length, 4);
  const restored = createWorkQueue(JSON.parse(JSON.stringify(saved)));
  assert.throws(() => restored.apply({ complete: [d.id], add: [report] }));
  assert.deepEqual(restored.snapshot(), saved);
  const [, , e, f] = restored.apply({ add: [west, report] });
  assert.deepEqual([e.id, f.id], ['work-list-5', 'work-list-6']);
  assert.equal(createWorkQueue(restored.snapshot()).snapshot().nextSerial, 7);
});

test('sparse snapshots require ordered canonical IDs below a safe next serial', () => {
  const { a, b } = setup();
  const sparse = { idPrefix: 'plan', items: [b], nextSerial: 4 };
  assert.throws(() => createWorkQueue({ idPrefix: 'plan', items: [b] }));
  for (const nextSerial of [0, 2, 2.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => createWorkQueue({ ...sparse, nextSerial }));
  }
  for (const id of ['plan-0', 'plan-01', 'plan-1.5', 'plan-1e0', 'side-2']) {
    assert.throws(() => createWorkQueue({ ...sparse, items: [{ ...a, id }] }));
  }
  assert.throws(() => createWorkQueue({ ...sparse, items: [b, a] }));
  assert.throws(() => createWorkQueue({ ...sparse, items: [b, b] }));
  const exhausted = createWorkQueue({ ...sparse, nextSerial: Number.MAX_SAFE_INTEGER });
  assert.throws(() => exhausted.apply({ complete: [b.id], add: [east] }));
  assert.deepEqual(exhausted.list(), [b]);
});

test('external inputs and returned views cannot assign identity or rewrite the queue', () => {
  const { queue, a } = setup();
  const forged = { ...report, id: a.id };
  assert.throws(() => createWorkQueue('   '));
  assert.throws(() => createWorkQueue({ ...queue.snapshot(), idPrefix: 'once' }));
  assert.throws(() => createWorkQueue({ idPrefix: 'plan', items: [a, a] }));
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
  assert.deepEqual(queue.list()[2], { ...report, id, status: 'pending' });
});

test('a handoff protects its target through overlapping calls and releases it on failure', async () => {
  const { queue, a, b } = setup();
  const edit = { update: [{ id: a.id, objective: 'Another request.' }] };
  let release!: () => void;
  const first = queue.dispatch(a.id, () => new Promise<void>(resolve => { release = resolve; }));
  await assert.rejects(queue.dispatch(a.id, async () => { throw new Error('Unavailable'); }));
  assert.throws(() => queue.apply(edit));
  assert.throws(() => queue.apply({ complete: [a.id] }));
  queue.apply({ remove: [b.id] });
  release();
  await first;
  queue.apply(edit);
  assert.equal(queue.get(a.id)?.objective, 'Another request.');
});
