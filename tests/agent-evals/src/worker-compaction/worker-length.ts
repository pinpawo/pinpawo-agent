import assert from 'node:assert/strict';
import { HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { restore, type ReplaySample } from './worker-view-replay';
import { samples, type Scenario } from './worker-crossing';

export const sizes = [16, 32, 64, 128, 256, 460] as const;
export const histories = ['related', 'unrelated'] as const;
export type History = typeof histories[number];
type Recorded = Parameters<typeof restore>[0];

// First-request input counts from the uncompressed B replay, before adding logs.
const base = { 'live-2': 13083, 'live-3': 13405, 'live-4': 13057 };
const headers = {
  related: '本批冷链随货附件的历史处理记录。档案页码、扫描与版面检查。',
  unrelated: '旧馆藏图书目录的历史处理记录。书目页码、扫描与版面检查。',
};
const fields = {
  related: ['shipment label', 'cargo stamp', 'truck log', 'manifest header', 'package index', 'seal field'],
  unrelated: ['catalog label', 'book stamp', 'shelf log', 'volume header', 'reading index', 'author field'],
};
const actions = ['image alignment', 'margin review', 'contrast check', 'font check', 'scan quality', 'layout review'];
const positions = [2, 4, 7];

// Nested, deterministic archival records. Neither history supplies the answer,
// a new instruction, a receipt or an alternative version of a task identifier.
export function archive(kind: History, position: number, count: number) {
  const lines = [headers[kind]];
  let state = position;
  const next = (max: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % max;
  };
  for (let i = 0; i < count; i++) {
    const field = fields[kind][next(fields[kind].length)];
    const action = actions[next(actions.length)];
    lines.push('Log ' + (100000 + i) + ' | page ' + (1 + next(position)) + ' | ' + field
      + ' | ' + action + ' | channel ' + (100 + next(800)) + ' | score ' + (900 + next(99)) + ' | normal');
  }
  return lines.join('\n');
}

export function withHistory(raw: Recorded[], kind: History, count: number): BaseMessage[] {
  const output: BaseMessage[] = [];
  let page = 0;
  for (const message of raw.map(restore)) {
    output.push(message);
    if (!ToolMessage.isInstance(message) || message.name !== 'read_manifest') continue;
    const slot = positions.indexOf(++page);
    if (slot < 0) continue;
    const lines = Math.floor((count + positions.length - 1 - slot) / positions.length);
    output.push(new HumanMessage({ id: 'archive-' + page, content: archive(kind, page, lines) }));
  }
  assert.equal(page, 11);
  assert.equal(output.length, raw.length + positions.length);
  return output;
}

export function linesFor(seed: ReplaySample, size: number) {
  // DeepSeek V4.1 Flash calibration at 90 and 2,400 records for both histories.
  // Keep record counts identical within each pair. The runner checks real usage.
  return Math.round((size * 1000 - base[seed] - 50) / 25);
}

export function jobs(repeats: number) {
  const cases: Scenario[] = ['unchanged', 'correction', 'unchanged', 'gap'];
  return Array.from({ length: repeats }, (_, round) => cases.flatMap((scenario, slot) =>
    samples.flatMap((seed, s) => sizes.flatMap((_, j) => {
      const size = sizes[(5 * j + 2 * s + slot + round) % sizes.length];
      const i = scenario === 'unchanged' ? 2 * round + slot / 2 : round;
      return histories.map((_, k) => {
        const kind = histories[(s + slot + j + k + round) % histories.length];
        return { seed, scenario, kind, size, i, key: [size, kind, seed, scenario, i].join('-') };
      });
    })))).flat();
}
