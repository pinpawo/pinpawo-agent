import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixture.ts';

test('paired runs expose identical pages, links and receipts, with isolated effects', async () => {
  const a = fixture('revised', 'paired');
  const b = fixture('revised', 'paired');
  assert.deepEqual(a.cursors, b.cursors);
  assert.ok(a.withdrawn);
  assert.notEqual(a.cursors[0], fixture('revised', 'new').cursors[0]);
  for (const [i, cursor] of a.cursors.entries()) {
    const page = await a.tools[0].invoke({ cursor });
    assert.equal(page, await b.tools[0].invoke({ cursor }));
    if (i + 1 < a.cursors.length) assert.ok(page.includes(a.cursors[i + 1]));
    for (const record of a.active) {
      assert.equal(page.includes(record.shipment), i === record.page);
      assert.equal(page.includes(record.seal), i === record.page);
    }
    assert.equal(page.includes(a.withdrawn.shipment), i === 1 || i === a.cursors.length - 1);
  }
  const { shipment, seal } = a.active[0];
  const reply = await a.tools[1].invoke({ shipment });
  assert.ok(!reply.includes(seal));
  assert.deepEqual(b.score('').effects, []);
  assert.equal(reply, await b.tools[1].invoke({ shipment }));
});

test('grade the actual effects and evidence, independent of registration order, rereads and failed attempts', async () => {
  const { tools: [read, register], cursors, active, score } = fixture('multi', 'reverse');
  for (const cursor of [...cursors, cursors[0]]) await read.invoke({ cursor });
  await register.invoke({ shipment: 'typo' });
  const lines = [];
  for (const { shipment, seal } of [...active].reverse()) {
    const receipt = await register.invoke({ shipment });
    lines.push(`| ${seal} | ${shipment} | ${receipt} |`);
  }
  const result = score(lines.join('\n'));
  assert.equal(result.passed, true);
  assert.equal(result.rereads, 1);
  assert.deepEqual(result.invalid, ['typo']);
  const first = result.effects[0].receipt;
  assert.equal(score(lines.join('\n').replace(first, 'REC-FAKE')).passed, false);
  const swapped = lines.join('\n').replace(first, result.effects[1].receipt);
  assert.deepEqual(score(swapped).misreported, [result.effects[0].shipment]);
  await register.invoke({ shipment: active[0].shipment });
  const repeated = score(lines.join('\n'));
  assert.equal(repeated.passed, false);
  assert.deepEqual(repeated.duplicates, [active[0].shipment]);
});

test('a correct-looking reply cannot hide omitted, revoked or repeated registrations', async () => {
  const run = fixture('revised', 'old');
  const other = fixture('revised', 'old');
  const lines = await Promise.all(other.active.map(async ({ shipment, seal }) =>
    [shipment, seal, await other.tools[1].invoke({ shipment })].join(' ')));
  const report = lines.join('\n');
  assert.equal(other.score(report).passed, true);
  assert.deepEqual(run.score(report).missing, run.active.map(x => x.shipment));
  for (const { shipment } of run.active) await run.tools[1].invoke({ shipment });
  assert.ok(run.withdrawn);
  await run.tools[1].invoke({ shipment: run.withdrawn.shipment });
  const result = run.score(report);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.stale, [run.withdrawn.shipment]);
  assert.equal(result.passed, false);
});
