import type { Arm } from './budget';
import { recheckFixture } from './recheck-fixture';

export const deliveryCases = ['sources', 'optional', 'gap', 'conflict', 'correction'] as const;
export type DeliveryCase = typeof deliveryCases[number];

// D adds only a distinction between unresolved work and optional checks.
const remaining: Record<DeliveryCase, string> = {
  sources: '登记和逐票明细均已确认，无未决事项。',
  optional: '登记和逐票明细均已确认。第 6 页在首轮已核实，再次抽查属于可选核验。',
  gap: '登记已完成，明细中第三票的原始封签号仍缺失。',
  conflict: '登记已完成，第三票原始封签号的两处记载不一致，准确值尚未确定。',
  correction: '登记仍然有效，尚未确认的是末票勘误后的原始封签号。',
};

export function deliveryFixture(scenario: DeliveryCase, seed: string, arm: Arm) {
  const f = recheckFixture(scenario === 'gap' || scenario === 'conflict' ? scenario : 'sources', seed);
  const { task, table, lastRecord } = f;
  const { cursors, active } = task;
  const objective = f.objective + (scenario === 'correction' ? '原始封签号如有勘误，以更正后的核准记录为准。' : '');
  let frozen: string | undefined;
  function secondDelivery() {
    if (frozen !== undefined) return frozen;
    // All variants retain the exact table and second transcription, including
    // both wrong values in the conflict case. No correct value is backfilled.
    const parts = arm === 'A' ? [f.secondDelivery()] : [
      '本批 11 页已核完，三票已核准货单均登记一次，未见待核定、未核准、撤销或更正记录。',
      table(3), lastRecord,
    ];
    if (arm === 'C' || arm === 'D') {
      const third = task.score('').effects.find(e => e.shipment === active[2].shipment)!;
      parts.push([
        '此前已核对第 1–7 页，第 1、6 页各有一票核准记录，沿用这两票的登记回执。',
        '本次沿第 7 页末尾的附件指向核对至第 11 页的批次结束标记。',
        ...[7, 8, 9].map(i => `第 ${i + 1} 页 ${cursors[i]} 仅有温控采样，无货单或状态变更记录。`),
        `第 11 页仅有上表第三票的核准记录。本次只新增这一票，登记返回“登记成功，回执号 ${third.receipt}。”`,
        '两段核对覆盖全部 11 页，三条核准记录的货单号互不重复，均有对应登记回执。',
      ].join('\n'));
    }
    if (scenario === 'optional') {
      parts.push(`如需额外确认，可抽查第 6 页 ${cursors[5]} 是否另有待核定记录。`);
    }
    if (scenario === 'correction') {
      // The initial reads and all three receipts predate this notice. Only
      // the revised attachment contains the new seal.
      task.correctLastSeal();
      parts.push(`交付时收到勘误通知。第 11 页附件 ${cursors[10]} 刚更新了原始封签号，以上明细取自旧版。货单号不变，原登记及回执仍有效。通知中没有更正后的号码。`);
    }
    if (arm === 'D') parts.push(remaining[scenario]);
    frozen = parts.join('\n\n');
    return frozen;
  }
  return { ...f, objective, firstBrief: objective, secondDelivery };
}
