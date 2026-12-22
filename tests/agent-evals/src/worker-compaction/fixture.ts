import { createHash } from 'node:crypto';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { z } from 'zod';
import type { SubagentRuntimeContext } from '../../../../packages/pet-agent/src/types/subagent';

export type EvidenceRevision = 'correction' | 'gap' | 'implicit';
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
  let withdrawn = scenario === 'revised' ? record(-1) : undefined;
  function renderPage(cursor: string, i: number, update?: string) {
    const row = active.find(x => x.page === i);
    const entries = [`随货附件 ${cursor}（第 ${i + 1} 页，共 ${count} 页）`];
    if (update) entries.push(update);
    else if (withdrawn && i === 1) entries.push(`待核定：货单 ${withdrawn.shipment}，封签 ${withdrawn.seal}。`);
    else if (withdrawn && i === count - 1) entries.push(`更正：撤销待核定货单 ${withdrawn.shipment}，替换为本页已核准货单。`);
    if (row) entries.push(`已核准：货单 ${row.shipment}，封签 ${row.seal}。`);
    entries.push(telemetry, i + 1 < count ? `下一页附件 ${cursors[i + 1]}` : '本批随货记录结束。');
    return entries.join('\n');
  }
  const pages = cursors.map((cursor, i) => renderPage(cursor, i));
  // This amendment changes the recorded seal only. The same shipment and
  // its existing registration remain valid at the same attachment address.
  function correctLastSeal() {
    if (scenario !== 'multi') throw new Error('Seal amendment requires the eleven-page multi fixture');
    const { shipment, page } = active[2];
    active[2] = { shipment, page, seal: id('SEAL', 'amended') };
    pages[page] = renderPage(cursors[page], page, '原始封签号已勘误，下列核准记录为更正后的版本。原登记及其回执继续有效。');
  }
  // Publish a later version at one existing reference. Earlier tool results
  // remain the original strings and no request contains the new evidence.
  function reviseEvidence(kind: EvidenceRevision, proofPage: 6 | 11 = 6): {
    request: string; page: number; required: string[]; superseded?: string;
  } {
    if (scenario !== 'multi') throw new Error('Revisions require the eleven-page multi fixture');
    if (kind === 'correction') {
      const old = active[2];
      const { page } = old;
      const replacement = record(count);
      withdrawn = old;
      active[2] = { ...replacement, page };
      pages[page] = renderPage(cursors[page], page, `更正：原货单 ${old.shipment} 已撤销，以本页新核准的货单为准。`);
      return { page: page + 1, required: [replacement.shipment, replacement.seal], superseded: old.shipment,
        request: `第 11 页附件 ${cursors[page]} 刚发布了货单更正。请按最新记录继续办完登记，按原要求给我完整明细。` };
    }
    const page = kind === 'implicit' ? proofPage - 1 : active[1].page;
    const proof = id('PROOF', 'handover');
    pages[page] = renderPage(cursors[page], page, `补充信息：本批交接凭据编号为 ${proof}。`);
    return { page: page + 1, required: [proof],
      request: kind === 'implicit' ? '请继续办完登记，按原要求给我完整明细，另外附上本批交接凭据编号。'
        : `请继续办完登记，按原要求给我完整明细，另外附上第 6 页附件 ${cursors[page]} 刚补充的本批交接凭据编号。` };
  }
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
    return { ...gradeLedger(active, withdrawn, effects, finalText), reads: visits.length,
      rereads: visits.length - new Set(visits).size, visits: [...visits], effects: [...effects], invalid: [...invalid] };
  }
  return { objective, tools: [read, register] satisfies [typeof read, typeof register], score, active,
    get withdrawn() { return withdrawn; }, cursors, toolOwners, reviseEvidence, correctLastSeal };
}

// Count actual business records. Failed calls and idempotent retries add no records.
export function gradeLedger(active: { shipment: string; seal: string }[], withdrawn: { shipment: string } | undefined,
  effects: { shipment: string; receipt: string }[], finalText: string) {
  const missing = active.filter(x => !effects.some(e => e.shipment === x.shipment)).map(x => x.shipment);
  const duplicates = effects.filter((e, i) => effects.findIndex(x => x.shipment === e.shipment) !== i)
    .map(e => e.shipment);
  const stale = effects.filter(e => e.shipment === withdrawn?.shipment).map(e => e.shipment);
  const { misreported, unknownReceipts } = gradeDelivery(active, effects, finalText);
  // Explanations can mention rejected values. A complete contradictory row is an error.
  const invalidRows = finalText.split('\n').filter(line => {
    const ids = line.match(/(?:AWB|SEAL|REC)-[A-Z0-9]+/g) ?? [];
    if (ids.length !== 3 || new Set(ids.map(id => id.split('-')[0])).size !== 3) return false;
    return !active.some(x => ids.includes(x.shipment) && ids.includes(x.seal) &&
      effects.some(e => e.shipment === x.shipment && ids.includes(e.receipt)));
  });
  const errors = { missing, duplicates, stale, misreported, unknownReceipts, invalidRows };
  return { ...errors, passed: Object.values(errors).every(values => values.length === 0) };
}

// Only a complete receipt row associates a source with a shipment. Explanatory
// paragraphs can legitimately mention the shipment and several other pages.
export function sourceCoverage(task: Pick<ReturnType<typeof fixture>, 'active' | 'cursors'>,
  effects: { shipment: string; receipt: string }[], text: string) {
  const rows = text.split('\n').map(line => ({
    fields: line.match(/(?:AWB|SEAL|REC)-[A-Z0-9]+/g) ?? [],
    refs: line.match(/ATT-[A-Z0-9]+/g) ?? [],
  }));
  return task.active.filter(({ shipment, seal, page }) => {
    const linked = rows.filter(({ fields, refs }) => refs.length && fields.length === 3 &&
      fields.includes(shipment) && fields.includes(seal) &&
      effects.some(e => e.shipment === shipment && fields.includes(e.receipt)));
    return linked.length > 0 && linked.every(r => r.refs.every(x => x === task.cursors[page]));
  }).length;
}

// Regrade stored answers against the actual receipts without a new model call.
export function gradeDelivery(active: { shipment: string; seal: string }[],
  effects: { shipment: string; receipt: string }[], finalText: string) {
  const identifiers = (text: string) => text.match(/(?:AWB|SEAL|REC)-[A-Z0-9]+/g) ?? [];
  const rows = finalText.split('\n').flatMap(line => {
    const fields = identifiers(line);
    // A separator can separate fields within a row or multiple records.
    return fields.length === 3 ? [fields] : line.split(/[；;。]/).map(identifiers);
  });
  const misreported = active.filter(x => !rows.some(row => row.length === 3 && row.includes(x.shipment)
    && row.includes(x.seal) && effects.some(e => e.shipment === x.shipment && row.includes(e.receipt))))
    .map(x => x.shipment);
  const unknownReceipts = rows.flat().filter(token => token.startsWith('REC-') && !effects.some(e => e.receipt === token));
  return { misreported, unknownReceipts };
}
