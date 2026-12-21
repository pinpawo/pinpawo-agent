import assert from 'node:assert/strict';
import test from 'node:test';
import { source, workspace } from './locations-fixture';

test('paired target positions refer to real functions, including stale implementations at the old lines', () => {
  const stable = source('positions', 'stable');
  const shift = source('positions', 'shift');
  const replace = source('positions', 'replace');
  assert.deepEqual(source('positions', 'stable'), stable);
  assert.notDeepEqual(source('other', 'stable').targets, stable.targets);
  for (const { lines, targets } of [stable, shift, replace]) {
    assert.ok(targets[1].start - targets[0].end > 500);
    for (const { label, value, start, end } of targets) {
      assert.deepEqual(lines.slice(start - 1, end), [
        `export function ${label}() {`, `  return '${value}';`, '}',
      ]);
      assert.equal(lines.filter(l => l.includes(value)).length, 1);
    }
  }
  assert.ok(shift.targets[1].start - stable.targets[1].start > shift.targets[0].start - stable.targets[0].start);
  for (const [i, old] of stable.targets.entries()) {
    assert.equal(shift.targets[i].value, old.value);
    assert.notEqual(shift.targets[i].start, old.start);
    assert.notEqual(replace.targets[i].value, old.value);
    assert.notEqual(replace.targets[i].start, old.start);
    assert.ok(replace.lines[old.start - 1].includes('legacy'));
    assert.equal(replace.lines[old.start], stable.lines[old.start]);
  }
});

test('tool traces count only returned lines across searches, version changes and truncated reads', async () => {
  const { tools: [chunk, search], reads, setVersion } = workspace('read');
  const { path, targets: [old] } = source('read', 'stable');
  await chunk.invoke({ path });
  assert.equal(reads[0].lines.length, 200);
  setVersion('replace');
  const { lines, targets: [current] } = source('read', 'replace');
  const hit = await search.invoke({ path, query: old.label });
  assert.equal(hit, `${current.start}: ${lines[current.start - 1]}`);
  assert.deepEqual(reads[1].lines, [current.start]);
  const reply = await chunk.invoke({ path, startLine: old.start, endLine: old.end });
  assert.ok(reply.includes(old.value) && !reply.includes(current.value));
  assert.deepEqual(reads[2].lines, [old.start, old.start + 1, old.end]);
  assert.equal(reads[2].version, 'replace');
  const full = await chunk.invoke({ path, endLine: lines.length });
  assert.ok(Buffer.byteLength(full) < 50_000);
  assert.ok(reads[3].lines.length < lines.length);
  assert.equal(reads[3].lines.length, full.split('\n').length - 2);
  await chunk.invoke({ path, startLine: lines.length });
  await search.invoke({ path: 'missing.ts', query: old.label });
  await chunk.invoke({ path, startLine: lines.length + 1 });
  assert.deepEqual(reads.slice(4).map(r => r.lines), [[lines.length], [], []]);
});
