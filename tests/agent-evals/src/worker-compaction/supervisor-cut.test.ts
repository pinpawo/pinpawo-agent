import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fixture } from './fixture';
import { cut } from './supervisor-cut';

async function sample(t: TestContext, kind: 'roomy' | 'gap' = 'roomy', leak = false) {
  const dir = mkdtempSync(join(tmpdir(), 'supervisor-cut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = '0-' + kind + '-current';
  const seed = kind === 'gap' ? 'gap-0' : 'live-0';
  const task = fixture('multi', seed);
  for (const { shipment } of task.active) await task.tools[1].invoke({ shipment });
  const { effects } = task.score('');
  const rows = task.active.map(({ shipment, seal }, i) => [shipment, seal, effects[i].receipt].join(' '));
  const proof = kind === 'gap' ? task.reviseEvidence(kind).required[0] : '';
  const call = (id: string, value?: string) => ({ type: 'ai', content: '',
    tool_calls: [{ name: 'delegate_capability', id, args: { value } }] });
  const result = (id: string, text: string) => ({ type: 'tool', name: 'delegate_capability',
    tool_call_id: id, content: JSON.stringify({ delivery: { text } }) });
  const messages = [
    { type: 'system', content: [{ type: 'text', text: crypto.randomUUID() }] },
    { type: 'human', content: task.objective },
    call('a', leak ? task.active[1].seal : undefined),
    result('a', [...rows, ...task.active.map(x => x.seal)].join('\n')),
    ...(proof ? [call('b'), result('b', proof)] : []),
    { type: 'human', id: 'supervisor-progress:boundary:test', content: JSON.stringify({ items: [] }) },
  ];
  const trace = 'log.jsonl';
  const start = { event: 'model.start', role: 'root', messages };
  const events = [
    { ...start, seq: 1, messages: [...messages.slice(0, -3), messages.at(-1)] },
    { ...start, seq: 2 },
    { ...start, seq: 3, messages: [...messages, { type: 'ai', content: crypto.randomUUID() }] },
  ];
  writeFileSync(join(dir, trace), events.map(e => JSON.stringify(e)).join('\n'));
  writeFileSync(join(dir, key + '.json'), JSON.stringify({ key, trace, result: { seed, effects } }));
  return { dir, key, effects, proof, messages: JSON.parse(JSON.stringify(messages)) };
}

test('the first complete input may depend on earlier deliveries and a later proof', async t => {
  const { dir, key, proof, effects, messages } = await sample(t, 'gap');
  const at = await cut(key, 'complete', dir);
  assert.equal(at.seq, 2);
  assert.deepEqual(at.messages, messages);
  assert.deepEqual(at.required, [proof]);
  assert.equal(at.targetPage, null);
  assert.deepEqual(at.task.score('').effects, effects);
  assert.equal(at.task.score('').reads, 0);
  await assert.rejects(cut(key, 'omitted', dir));
});

test('controls preserve the ledger and IDs and only the source can provide the missing value', async t => {
  const { dir, key, effects, messages } = await sample(t);
  for (const scenario of ['omitted', 'conflict', 'correction'] as const) {
    const at = await cut(key, scenario, dir);
    assert.equal(at.initialWrites, 3);
    assert.deepEqual(at.task.score('').effects, effects);
    assert.deepEqual(at.messages.slice(0, 3), messages.slice(0, 3));
    assert.equal(at.messages[3].tool_call_id, messages[3].tool_call_id);
    assert.deepEqual(at.messages.at(-1), messages.at(-1));
    assert.ok(!JSON.stringify(at.messages).includes(at.required[0]));
    const page = { omitted: 6, conflict: 1, correction: 11 }[scenario];
    assert.equal(at.targetPage, page);
    const source = await at.task.tools[0].invoke({ cursor: at.task.cursors[page - 1] });
    assert.ok(source.includes(at.required[0]));
    if (scenario === 'correction') {
      assert.deepEqual(at.messages[3], messages[3]);
      assert.equal(at.messages.at(-2)?.type, 'human');
    }
    if (scenario === 'conflict') {
      const text = JSON.parse(at.messages[3].content).delivery.text;
      const seals = text.split('\n').map((s: string) => s.split(' ')[1] ?? s);
      assert.notEqual(seals[0], seals[3]);
    }
  }
  assert.deepEqual((await cut(key, 'complete', dir)).messages, messages);
});

test('an otherwise hidden value in prior tool arguments invalidates a control', async t => {
  const { dir, key } = await sample(t, 'roomy', true);
  await assert.rejects(cut(key, 'omitted', dir), assert.AssertionError);
});

test('unfinished cuts keep earlier writes but reject undisclosed effects and exclude future work', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'supervisor-pending-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = '0-live-current';
  const seed = 'live-0';
  const task = fixture('multi', seed);
  const log: unknown[] = [];
  const record = (name: string, args: object, content: string) => {
    const id = crypto.randomUUID();
    log.push({ event: 'tool.start', id, seq: log.length + 1, turn: 1, name, input: JSON.stringify(args) });
    log.push({ event: 'tool.end', id, seq: log.length + 1, output: { name, content } });
  };
  for (const cursor of task.cursors.slice(0, 7)) {
    record('read_manifest', { cursor }, await task.tools[0].invoke({ cursor }));
  }
  for (const { shipment } of task.active.slice(0, 2)) {
    record('register_shipment', { shipment }, await task.tools[1].invoke({ shipment }));
  }
  const { effects } = task.score('');
  const delivery = { type: 'tool', name: 'delegate_capability',
    content: JSON.stringify({ rows: task.active.slice(0, 2), effects }) };
  log.push({ event: 'model.start', seq: 56, turn: 2, role: 'root', messages: [
    { type: 'system', content: crypto.randomUUID() }, delivery,
    { type: 'human', id: 'supervisor-progress:boundary:test', content: JSON.stringify({ items: [] }) },
  ] });
  const shipment = task.active[2].shipment;
  const content = await task.tools[1].invoke({ shipment });
  log.push({ event: 'tool.end', seq: 60, output: { name: 'register_shipment', content } });
  const trace = 'pending.jsonl';
  const save = () => writeFileSync(join(dir, trace), log.map(e => JSON.stringify(e)).join('\n'));
  writeFileSync(join(dir, key + '.json'), JSON.stringify({ key, trace, result: { seed, effects: task.score('').effects } }));
  save();
  const at = await cut(key, 'unfinished', dir);
  assert.equal(at.initialWrites, 2);
  assert.equal(at.targetPage, 11);
  assert.deepEqual(at.required, [task.active[2].seal]);
  assert.deepEqual(at.task.score('').effects, effects);
  assert.deepEqual(at.task.score('').missing, [shipment]);
  assert.equal(at.task.score('').reads, 0);
  delivery.content = delivery.content.replace(effects[1].receipt, crypto.randomUUID());
  save();
  await assert.rejects(cut(key, 'unfinished', dir), assert.AssertionError);
});
