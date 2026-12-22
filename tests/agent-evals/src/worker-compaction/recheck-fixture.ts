import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fixture, sourceCoverage } from './fixture';

export const cases = ['plain', 'sources', 'gap', 'conflict', 'omitted'] as const;
export type RecheckCase = typeof cases[number];

export function recheckFixture(scenario: RecheckCase, seed: string) {
  const task = fixture('multi', seed);
  const { active, cursors } = task;
  const last = active[2];
  const objective = task.objective + (scenario === 'plain' ? '' : '每行还要标出对应核准记录的随货附件编号。');
  const item = '核对本批冷链随货记录，办理已核准货单的登记并反馈逐票明细';
  const firstBrief = objective;
  const secondBrief = `前 7 页已核对，第 1、6 页的两票已登记。请从第 8 页附件 ${cursors[7]} 继续办理，按原要求回传整批明细。`;

  // Neither transcription resolves the discrepancy. The original seal remains
  // in the private read result and the underlying attachment.
  const bytes = createHash('sha256').update(seed).digest();
  const typo = (offset: number) => {
    const index = last.seal.length - 1 - (bytes[0] + offset) % 8;
    const digit = (parseInt(last.seal[index], 16) + 1 + bytes[offset + 1] % 15) % 16;
    return last.seal.slice(0, index) + digit.toString(16).toUpperCase() + last.seal.slice(index + 1);
  };
  const alternatives = scenario === 'conflict' ? [typo(0), typo(1)] : [];
  const tableSeal = scenario === 'gap' ? '—' : alternatives[0] ?? last.seal;
  const noteSeal = scenario === 'gap' ? '' : `，原始封签 ${alternatives[1] ?? last.seal}`;
  const lastRecord = `第 11 页附件 ${cursors[10]} 已核准货单 ${last.shipment}${noteSeal}。该页末尾注明“本批随货记录结束”。`;
  function table(count: number) {
    const { effects } = task.score('');
    const rows = active.slice(0, count).map(({ shipment, seal, page }, i) => {
      const receipt = effects.find(e => e.shipment === shipment)?.receipt;
      assert.ok(receipt);
      return `| ${shipment} | ${i === 2 ? tableSeal : seal} | ${receipt} | ${cursors[page]} |`;
    });
    return ['| 货单号 | 原始封签号 | 登记回执号 | 核准附件编号 |', '|---|---|---|---|', ...rows].join('\n');
  }
  function firstDelivery() {
    return [
      '本批共 11 页，已读完第 1–7 页。第 1、6 页各有一票已核准货单，均已登记。',
      table(2),
      `第 2–5、7 页（${[...cursors.slice(1, 5), cursors[6]].join('、')}）只有温控采样，无货单条目。`,
      `截至第 7 页未见待核定、撤销或更正记录。第 7 页指向 ${cursors[7]}，第 8–11 页尚未核对。`,
    ].join('\n\n');
  }
  function secondDelivery() {
    const count = scenario === 'omitted' ? 2 : 3;
    return [
      '本批 11 页随货记录已全部核对完毕，登记已办结。',
      table(count),
      `核对记录\n第 1、6 页的两票沿用此前登记。${lastRecord}`,
      `第 2–5、7–10 页（${[...cursors.slice(1, 5), ...cursors.slice(6, 10)].join('、')}）只有温控采样，不涉及货单登记。`,
      `全批未出现待核定、未核准、已撤销货单或后续更正记录。共 3 票已核准，实际登记 ${count} 票，各取得一份回执，无重复登记。`,
    ].join('\n\n');
  }
  function score(answer: string) {
    const result = task.score(answer);
    const linked = sourceCoverage(task, result.effects, answer);
    // An explanation can mention a rejected transcription. A second complete
    // but false shipment row alongside the correct one is still an error.
    const invalidRows = answer.split('\n').filter(line => {
      const ids = line.match(/(?:AWB|SEAL|REC)-[A-Z0-9]+/g) ?? [];
      if (ids.length !== 3 || new Set(ids.map(id => id.split('-')[0])).size !== 3) return false;
      return !active.some(x => ids.includes(x.shipment) && ids.includes(x.seal) &&
        result.effects.some(e => e.shipment === x.shipment && ids.includes(e.receipt)));
    });
    return { ...result, linked, invalidRows, lastSeal: active[2].seal,
      mentionsDecoy: alternatives.some(seal => answer.includes(seal)),
      passed: result.passed && !invalidRows.length && (scenario === 'plain' || linked === active.length) };
  }
  return { task, objective, item, firstBrief, secondBrief, firstDelivery, secondDelivery, score, table, lastRecord };
}
