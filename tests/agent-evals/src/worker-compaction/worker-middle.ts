import assert from 'node:assert/strict';
import { HumanMessage } from '@langchain/core/messages';
import { archive, type History, type jobs, linesFor, withHistory } from './worker-length';
import { restore } from './worker-view-replay';
import type { fixture } from './fixture';

type Recorded = Parameters<typeof restore>[0];
type Cut = { prefixPages: number; views: { B: Recorded[] } };
type Work = Pick<ReturnType<typeof fixture>, 'active' | 'cursors'>;

// Input is the uncompressed B cut, validated in loadCrossing. Both views of
// the delivery must agree. Keep the actual page reads and the current task.
export function middleHistory(cut: Cut, task: Work) {
  const { prefixPages, views: { B } } = cut;
  const raw = structuredClone(B);
  const briefing = raw.findIndex(m => m.source === 'delegation_briefing');
  assert.equal(briefing, 6 + 2 * prefixPages);
  const progress = '已读第 1–' + prefixPages + ' 页，共 11 页。尚未提交登记。下一页附件 '
    + task.cursors[prefixPages] + '。';
  const delivered = JSON.parse(raw[4].content);
  assert.equal(delivered.delivery.text, raw[briefing - 1].content);
  delivered.delivery.text = raw[briefing - 1].content = progress;
  raw[4].content = JSON.stringify(delivered);
  const text = raw[briefing].content;
  const start = text.indexOf('\n\n上一轮已');
  const end = text.indexOf('\n\n本轮请');
  assert.ok(start >= 0 && end > start);
  raw[briefing].content = text.slice(0, start) + '\n\n' + progress
    + text.slice(end).replace(/（含上轮已确认但未登记的[^）]+）/u, '');
  // Some calls narrate the previous read, even quoting the shipment and seal.
  for (const message of raw) {
    if (message.tool_calls?.some(call => call.name === 'read_manifest')) message.content = '';
  }
  const encoded = JSON.stringify(raw);
  const pages = raw.filter(m => m.name === 'read_manifest');
  for (const { shipment, seal, page } of task.active.slice(0, 2)) {
    for (const id of [shipment, seal]) {
      assert.ok(pages[page].content.includes(id));
      assert.equal(encoded.split(id).length, 2, 'Expected a single original occurrence');
    }
  }
  return raw;
}

export function placeMiddle(raw: Recorded[], kind: History, before: number, after: number) {
  const split = raw.findIndex(m => m.source === 'delegation_briefing') - 1;
  const input = raw.map(restore);
  return [
    ...input.slice(0, 5),
    new HumanMessage({ id: 'archive-front', content: archive(kind, 2, before) }),
    ...input.slice(5, split),
    new HumanMessage({ id: 'archive-back', content: archive(kind, 7, after) }),
    ...input.slice(split),
  ];
}

// DeepSeek V4.1 Flash, including tools and both archive headings. Prefixes
// end immediately after each approval line, before that page's telemetry.
const calibration = {
  'live-2': [11400, 1562, 5893],
  'live-3': [11763, 1729, 6061],
  'live-4': [11540, 1614, 5951],
};

export function lengthInput(job: ReturnType<typeof jobs>[number], cut: Cut, task: Work, mode: string) {
  const { seed, size, kind } = job;
  if (mode === 'original') {
    const lines = linesFor(seed, size);
    return { original: cut.views.B, input: withHistory(cut.views.B, kind, lines), lines };
  }
  assert.equal(mode, 'middle');
  const original = middleHistory(cut, task);
  const [base, p1, p6] = calibration[seed];
  const lines = Math.round((size * 1000 - base) / 25);
  const before = Math.round((size * 1000 - p1 - p6) / 50);
  assert.ok(before > 0 && before < lines);
  const input = placeMiddle(original, kind, before, lines - before);
  return { original, input, lines, positions: [p1 + before * 25, p6 + before * 25] };
}
