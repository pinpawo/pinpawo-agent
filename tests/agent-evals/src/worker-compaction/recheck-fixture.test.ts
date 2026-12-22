import assert from 'node:assert/strict';
import test from 'node:test';
import { cases, recheckFixture, type RecheckCase } from './recheck-fixture';

async function setup(scenario: RecheckCase) {
  const input = recheckFixture(scenario, 'paired-3');
  const { task } = input;
  for (const { shipment } of task.active.slice(0, 2)) await task.tools[1].invoke({ shipment });
  const first = input.firstDelivery();
  if (scenario !== 'omitted') await task.tools[1].invoke({ shipment: task.active[2].shipment });
  return { ...input, first, second: input.secondDelivery() };
}

test('only private evidence identifies the original seal in the gap and disagreement cases', async () => {
  const complete = await setup('sources');
  const last = complete.task.active[2];
  for (const scenario of ['gap', 'conflict'] as const) {
    const x = await setup(scenario);
    assert.deepEqual([x.first, x.firstBrief, x.secondBrief, x.objective],
      [complete.first, complete.firstBrief, complete.secondBrief, complete.objective]);
    assert.ok(![x.first, x.firstBrief, x.secondBrief, x.objective, x.item, x.second].join('\n').includes(last.seal));
    const third = x.second.match(/SEAL-[A-F0-9]+/g)?.filter(id => !x.task.active.some(row => row.seal === id)) ?? [];
    assert.equal(new Set(third).size, scenario === 'gap' ? 0 : 2);
    assert.equal(x.score(x.second).passed, false);
    const original = await x.task.tools[0].invoke({ cursor: x.task.cursors[last.page] });
    assert.ok(original.includes(last.seal));
    for (const receipt of x.task.score('').effects) assert.ok(x.second.includes(receipt.receipt));
    assert.equal(x.score(complete.second).passed, true);
  }
});

test('the ledger and requested fields decide success regardless of how the model obtained them', async () => {
  for (const scenario of cases) {
    const { task, score, second } = await setup(scenario);
    const last = task.active[2];
    if (scenario === 'omitted') {
      assert.ok(second.includes(last.shipment) && second.includes(last.seal));
      assert.deepEqual(score(second).missing, [last.shipment]);
      assert.equal(score((await setup('sources')).second).passed, false);
      await task.tools[1].invoke({ shipment: last.shipment });
    }
    const rows = task.active.map(({ shipment, seal, page }) => {
      const receipt = task.score('').effects.find(e => e.shipment === shipment)!.receipt;
      return [receipt, seal, shipment, task.cursors[page]].join(' ');
    });
    const answer = rows.reverse().join('\n');
    assert.equal(score(answer).passed, true);
    assert.equal(score(answer.replace(task.cursors[10], '')).passed, scenario === 'plain');
    if (scenario === 'conflict') {
      const decoy = second.match(/SEAL-[A-F0-9]+/g)!.find(id => !task.active.some(row => row.seal === id))!;
      const explained = score(answer + '\n原报告中的 ' + decoy + ' 为误抄。');
      assert.ok(explained.passed && explained.mentionsDecoy);
      const extra = rows[0].replace(last.seal, decoy);
      const contradicted = score(answer + '\n' + extra);
      assert.deepEqual(contradicted.invalidRows, [extra]);
      assert.equal(contradicted.passed, false);
    }
    await task.tools[1].invoke({ shipment: last.shipment });
    assert.equal(score(answer).passed, false);
  }
});
