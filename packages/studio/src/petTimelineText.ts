const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const limit = 500;

function clip(text: string, budget: number): string {
  if (text.length <= budget) return text;
  let count = 0;
  let end = 0;
  for (const segment of graphemes.segment(text)) {
    if (++count === budget) end = segment.index;
    if (count > budget) return text.slice(0, end).trimEnd() + '…';
  }
  return text;
}

/** Bound only the displayed Pet text. Keep space for a trusted dispatch status. */
export function petTimelineText(text: string, status?: string): string {
  if (!status) return clip(text, limit);
  const remaining = limit - Array.from(graphemes.segment(status)).length - 2;
  if (!text || remaining <= 0) return clip(status, limit);
  return clip(text, remaining) + '\n\n' + status;
}
