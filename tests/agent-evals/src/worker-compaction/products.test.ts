import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, getBufferString } from '@langchain/core/messages';
import { product } from './products.ts';

for (const kind of ['document', 'code'] as const) {
  test(kind + ' replays closed exchanges, with one-time receipts and retrievable body details', async () => {
    const { batches, targets, stale, tools: [, read] } = product(kind, 'sample');
    const late = product(kind, 'sample', true);
    assert.deepEqual(late.targets, targets);
    assert.deepEqual(late.stale, stale);
    assert.equal(getBufferString(late.batches.flat().slice(0, -2)), getBufferString(batches.flat().slice(0, -2)));
    assert.ok(targets.every(t => !late.batches.at(-1)!.at(-1)!.text.includes(t.fact)));
    assert.deepEqual(batches.map(b => getBufferString(b)),
      product(kind, 'sample').batches.map(b => getBufferString(b)));
    assert.notEqual(targets[0].ref, product(kind, 'other').targets[0].ref);
    for (const batch of batches) {
      for (let i = 0; i < batch.length; i += 2) {
        const request = batch[i], result = batch[i + 1];
        assert.ok(AIMessage.isInstance(request) && ToolMessage.isInstance(result));
        assert.equal(request.tool_calls![0].id, result.tool_call_id);
        assert.equal(request.tool_calls![0].name, result.name);
      }
    }
    const all = await read.invoke({ query: '' });
    for (const [i, { ref, fact, detail }] of targets.entries()) {
      const archive = await read.invoke({ query: ref });
      assert.ok(archive.includes(detail) && all.includes(archive));
      assert.ok(!all.includes(fact));
      assert.ok(!getBufferString(batches.flat()).includes(detail));
      assert.ok(getBufferString(batches[i]).includes(ref) && getBufferString(batches[i]).includes(fact));
      assert.ok(!getBufferString(batches.slice(i + 1).flat()).includes(ref));
    }
    for (const ref of stale) assert.ok(all.includes(ref));
  });

  test(kind + ' grades the associations and actual writes, regardless of lookup strategy', async () => {
    const { targets, tools: [execute, read], stale, score } = product(kind, 'sample');
    const answer = targets.map(x => [x.detail, x.ref, x.fact].join(' | ')).reverse().join('\n');
    assert.ok(score(answer).passed);
    const table = targets.map(x => '| **' + x.fact + '** | [' + x.ref + '](' + x.ref + ') | `' + x.detail + '` |');
    assert.ok(score(table.join('\n')).passed);
    assert.equal(score(table.join(' ')).passed, false);
    await read.invoke({ query: targets[0].job });
    await execute.invoke({ job: 'missing' });
    assert.ok(score(answer).passed);
    const [first, second] = targets;
    assert.equal(score(answer.replace(first.fact, second.fact)).passed, false);
    assert.equal(score(answer.replace(first.detail, second.detail)).passed, false);
    assert.equal(score(answer.replace(first.ref, '')).passed, false);
    assert.equal(score(answer + '\n' + stale[0]).passed, false);
    const repeated = await execute.invoke({ job: first.job });
    assert.ok(!repeated.includes(first.fact));
    assert.equal(score(answer).duplicates, 1);
    assert.equal(score(answer).passed, false);
  });
}
