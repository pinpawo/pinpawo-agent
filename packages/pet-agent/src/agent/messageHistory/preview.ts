// A preview includes its truncation marker and never splits a UTF-16 pair.
export const MAX_PREVIEW_CHARS = 1024;
export const TOTAL_PREVIEW_CHARS = 16_384;

export function preview(text: string, limit = MAX_PREVIEW_CHARS) {
  if (text.length <= limit) return text;
  const marker = '\n[…truncated…]\n';
  const half = Math.floor((limit - marker.length) / 2);
  if (half < 1) return limit ? '…' : '';
  const head = text.slice(0, half).replace(/[\uD800-\uDBFF]$/, '');
  const tail = text.slice(-half).replace(/^[\uDC00-\uDFFF]/, '');
  return head + marker + tail;
}
