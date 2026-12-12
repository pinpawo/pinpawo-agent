import { petTimelineText } from '@pinpawo/studio-core';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { toString } from 'mdast-util-to-string';
import { gfm } from 'micromark-extension-gfm';

const parse = (body: string) => fromMarkdown(body, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
const isPlain = (document: ReturnType<typeof parse>) => document.children.every(
  block => block.type === 'paragraph' && block.children.every(child => child.type === 'text'),
);

export function plainPreview(text: string): boolean {
  return !!text.trim() && petTimelineText(text) === text && !text.includes('artifact://') && isPlain(parse(text));
}

/** A Timeline preview is display only. The original is always the reader's source. */
export function petReplyPreview(body: string): { text: string; summarize: boolean } | undefined {
  const bounded = petTimelineText(body);
  try {
    const document = parse(body);
    if (isPlain(document) && !body.includes('artifact://')) {
      return bounded === body ? undefined : { text: bounded, summarize: true };
    }
    // Retain prose and link labels, not code, HTML, tables or internal URIs.
    const prose = document.children
      .filter(block => ['heading', 'paragraph', 'blockquote', 'list'].includes(block.type))
      .map(block => toString(block, { includeHtml: false }).trim())
      .filter(text => text && !text.includes('artifact://'))
      .join('\n');
    const text = petTimelineText(prose);
    return { text: text || 'Open the full reply.', summarize: bounded !== body || !text || text !== prose };
  } catch {
    // Malformed markup cannot make delivery depend on a preview.
    return { text: 'Open the full reply.', summarize: true };
  }
}
