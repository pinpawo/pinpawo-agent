import { petTimelineText } from '@pinpawo/studio-core';
import type { Nodes } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { toString } from 'mdast-util-to-string';
import { gfm } from 'micromark-extension-gfm';

function parse(body: string) {
  return fromMarkdown(body, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
}

function plain(document: ReturnType<typeof parse>) {
  return document.children.every(block => block.type === 'paragraph' && block.children.every(child => child.type === 'text'));
}

function prose(node: Nodes): string {
  switch (node.type) {
    case 'listItem': {
      const marker = node.checked == null ? '' : node.checked ? '[x] ' : '[ ] ';
      return marker + node.children.map(prose).filter(Boolean).join(' ');
    }
    case 'heading':
    case 'paragraph':
    case 'tableCell':
      return toString(node, { includeHtml: false });
    default:
      return 'children' in node ? node.children.map(prose).filter(Boolean).join(' ') : '';
  }
}

/** Only the completed public reply enters this projection. Links contribute labels, never targets. */
export function initialReplySummary(body: string): string | undefined {
  try {
    const document = parse(body);
    if (plain(document) && !/artifact:\/\//i.test(body) && petTimelineText(body) === body) return;
    const text = prose(document).replace(/artifact:\/\/\S+/gi, '').replace(/\s+/g, ' ').trim();
    if (text) return petTimelineText(text);
  } catch { /* A preview failure cannot prevent publication. */ }
  return 'View full message.';
}

function hasTasks(node: Nodes): boolean {
  return (node.type === 'listItem' && node.checked != null)
    || ('children' in node && node.children.some(hasTasks));
}

export function validReplySummary(text: string, body: string): boolean {
  // Free-form prose cannot reliably preserve the state of each task.
  return !!text.trim() && text.length <= 8_000 && !/artifact:\/\//i.test(text)
    && petTimelineText(text) === text && plain(parse(text)) && !hasTasks(parse(body));
}
