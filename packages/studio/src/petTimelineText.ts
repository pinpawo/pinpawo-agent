const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' });

/** Display limit including the ellipsis. Never apply this to a completed Agent body. */
export function petTimelineText(text: string, limit = 500): string {
  if (text.length <= limit) return text;
  let count = 0;
  let last = 0;
  for (const { index } of graphemes.segment(text)) {
    if (++count > limit) return text.slice(0, last).trimEnd() + '…';
    last = index;
  }
  return text;
}
