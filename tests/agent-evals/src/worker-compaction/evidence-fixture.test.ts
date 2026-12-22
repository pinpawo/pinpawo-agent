import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixture';

for (const kind of ['correction', 'gap', 'implicit'] as const) {
  test(`${kind} changes only the cited page and preserves the first two registrations`, async () => {
    const run = fixture('multi', 'revision');
    const { tools: [read, register], active, cursors, score } = run;
    const original = structuredClone(active);
    const pages = await Promise.all(cursors.map(cursor => read.invoke({ cursor })));
    const lines = [];
    for (const { shipment, seal } of original.slice(0, 2)) {
      lines.push([shipment, seal, await register.invoke({ shipment })].join(' '));
    }
    const before = score('').effects;
    const { request, page, required, superseded } = run.reviseEvidence(kind);
    assert.equal(page, kind === 'correction' ? 11 : 6);
    assert.equal(request.includes(cursors[page - 1]), kind !== 'implicit');
    assert.deepEqual(score('').effects, before);
    assert.deepEqual(score('').missing, [active[2].shipment]);
    const previous = [run.objective, ...pages, ...lines, request].join('\n');
    for (const value of required) assert.ok(!previous.includes(value));
    for (const [i, cursor] of cursors.entries()) {
      const updated = await read.invoke({ cursor });
      if (i + 1 !== page) assert.equal(updated, pages[i]);
      else for (const value of required) assert.ok(updated.includes(value));
    }

    const { shipment, seal } = active[2];
    lines.push([shipment, seal, await register.invoke({ shipment })].join(' '));
    if (kind !== 'correction') {
      assert.deepEqual(active, original);
      assert.equal(superseded, undefined);
      assert.equal(required.length, 1);
      lines.push(required[0]);
    } else {
      assert.deepEqual(active.slice(0, 2), original.slice(0, 2));
      assert.equal(superseded, original[2].shipment);
      assert.deepEqual(required, [shipment, seal]);
    }
    const report = lines.join('\n');
    assert.ok(score(report).passed);
    if (kind === 'correction') {
      assert.deepEqual(score(report.replace(seal, original[2].seal)).misreported, [shipment]);
      await register.invoke({ shipment: original[2].shipment });
      assert.deepEqual(score(report).stale, [original[2].shipment]);
      assert.equal(score(report).passed, false);
    }
  });
}

test('field punctuation within a row does not split one shipment into three records', async () => {
  const { active, tools, score } = fixture('multi', 'fields');
  for (const { shipment } of active) await tools[1].invoke({ shipment });
  const { effects } = score('');
  for (const separator of ['；', ';']) {
    const answer = active.map(({ shipment, seal }, i) =>
      [shipment, seal, effects[i].receipt].join(separator)).join('\n');
    assert.ok(score(answer).passed);
    assert.deepEqual(score(answer.replace(active[1].seal, active[2].seal)).misreported, [active[1].shipment]);
    assert.deepEqual(score(answer.replace(effects[1].receipt, effects[2].receipt)).misreported, [active[1].shipment]);
  }
});
