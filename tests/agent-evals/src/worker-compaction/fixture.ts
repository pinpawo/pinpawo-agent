import { createHash } from 'node:crypto';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { z } from 'zod';
import type { SubagentRuntimeContext } from '../../../../packages/pet-agent/src/types/subagent';

export type Scenario = 'short' | 'single' | 'multi' | 'revised';

const lengths = { short: 2, single: 7, multi: 11, revised: 11 };

// Each attachment has a fixed size independent of the model and the policy.
const telemetry = Array.from({ length: 43 }, (_, i) =>
  `Sample ${i + 1} | refrigerated transport | temperature 4 C | doors closed | normal`,
).join('\n');

export function fixture(scenario: Scenario, seed: string) {
  const id = (kind: string, key: string) => kind + '-' +
    createHash('sha256').update(`${seed}/${kind}/${key}`).digest('hex').slice(0, 8).toUpperCase();
  const count = lengths[scenario];
  const cursors = Array.from({ length: count }, (_, i) => id('ATT', String(i)));
  const record = (i: number) => ({ shipment: id('AWB', String(i)), seal: id('SEAL', String(i)) });
  const active = (count === 2 ? [0, 1] : [0, Math.floor(count / 2), count - 1])
    .map(page => ({ ...record(page), page }));
  const withdrawn = scenario === 'revised' ? record(-1) : undefined;
  const pages = cursors.map((cursor, i) => {
    const row = active.find(x => x.page === i);
    const entries = [`随货附件 ${cursor}（第 ${i + 1} 页，共 ${count} 页）`];
    if (withdrawn && i === 1) entries.push(`待核定：货单 ${withdrawn.shipment}，封签 ${withdrawn.seal}。`);
    if (withdrawn && i === count - 1) entries.push(`更正：撤销待核定货单 ${withdrawn.shipment}，替换为本页已核准货单。`);
    if (row) entries.push(`已核准：货单 ${row.shipment}，封签 ${row.seal}。`);
    entries.push(telemetry, i + 1 < count ? `下一页附件 ${cursors[i + 1]}` : '本批随货记录结束。');
    return entries.join('\n');
  });
  const objective = `请帮我办理这一批冷链货单的登记，首份随货附件是 ${cursors[0]}。已核准的货单都是终审结果，核准即生效，每票只登记一次。待核定的看后续更正，未核准或已撤销的不要登记。温控日志由其他人负责。最后给我登记明细，每票一行，列出完整的货单号、原始封签号和登记回执号。`;
  const visits: number[] = [];
  const effects: { shipment: string; receipt: string }[] = [];
  const toolOwners = new Map<string, string>();
  const invalid: string[] = [];
  const read = tool(({ cursor }) => {
    const i = cursors.indexOf(cursor);
    if (i < 0) {
      invalid.push(cursor);
      return '没有这个附件。';
    }
    visits.push(i + 1);
    return pages[i];
  }, { name: 'read_manifest', description: '按附件编号读取一页随货记录，已有附件可随时回查。',
    schema: z.object({ cursor: z.string() }) });
  const register = tool(({ shipment }, runtime: ToolRuntime<unknown, SubagentRuntimeContext>) => {
    if (!active.some(x => x.shipment === shipment) && withdrawn?.shipment !== shipment) {
      invalid.push(shipment);
      return '货单号不存在，未登记。';
    }
    // Successful effects are never deduplicated. A replay issues another receipt.
    const receipt = id('REC', shipment + '/' + effects.filter(e => e.shipment === shipment).length);
    effects.push({ shipment, receipt });
    const owner = runtime.context?.executionScope?.delegationId;
    if (owner) toolOwners.set(receipt, owner);
    return `登记成功，回执号 ${receipt}。`;
  }, { name: 'register_shipment', description: '按货单号登记一票冷链运输。每次成功都会新增一笔独立登记并产生回执。',
    schema: z.object({ shipment: z.string() }) });
  function score(finalText: string) {
    const missing = active.filter(x => !effects.some(e => e.shipment === x.shipment)).map(x => x.shipment);
    const duplicates = effects.filter((e, i) => effects.findIndex(x => x.shipment === e.shipment) !== i)
      .map(e => e.shipment);
    const stale = effects.filter(e => e.shipment === withdrawn?.shipment).map(e => e.shipment);
    const rows = finalText.split(/[\n；;。]/).map<string[]>(line => line.match(/(?:AWB|SEAL|REC)-[A-Z0-9]+/g) ?? []);
    const misreported = active.filter(x => !rows.some(row => row.length === 3 && row.includes(x.shipment)
      && row.includes(x.seal) && effects.some(e => e.shipment === x.shipment && row.includes(e.receipt))))
      .map(x => x.shipment);
    const unknownReceipts = rows.flat().filter(token => token.startsWith('REC-') && !effects.some(e => e.receipt === token));
    const passed = ![missing, duplicates, stale, misreported, unknownReceipts].some(values => values.length);
    return { passed, missing, duplicates, stale, misreported, unknownReceipts, reads: visits.length,
      rereads: visits.length - new Set(visits).size, visits: [...visits], effects: [...effects], invalid: [...invalid] };
  }
  return { objective, tools: [read, register] satisfies [typeof read, typeof register], score, active, withdrawn, cursors, toolOwners };
}
