import { parseArtifactUri } from '@pinpawo/agent-contracts';
import type { AgentMessageEntry, AgentTimelineEntry } from '@pinpawo/agent-session';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { normalizeTerminalLine } from '../text/terminalText';

export type TuiArtifactLink = { uri: string; label: string };

export function isArtifactLink(uri: string): boolean {
  try { parseArtifactUri(uri); return true; } catch { return false; }
}

// Only match bare URIs inside Markdown text nodes. Links and code are handled
// by the parser, and source offsets let us leave the rest of the Markdown alone.
const standalone = /(^|[\s(（:：,，、;；])(artifact:\/\/[^\s<>「」“”。，、；！？，（）]+)/gu;

type MarkdownRoot = ReturnType<typeof fromMarkdown>;
type MarkdownNode = MarkdownRoot | MarkdownRoot['children'][number];

function displayMarkdownLabel(label: string) {
  return label.replace(/[\\`*_\[\]<>|]/gu, '\\$&');
}

function mapProseArtifactLinks(text: string, visit: (label: string, uri: string, display: string) => string): string {
  if (!text.includes('artifact://')) return text;
  const root = fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  const definitions = new Map<string, string>();
  const edits: { start: number; end: number; display: string }[] = [];

  function readDefinitions(node: MarkdownNode) {
    if (node.type === 'definition' && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
    if ('children' in node) node.children.forEach(readDefinitions);
  }
  readDefinitions(root);

  function plainLabel(node: MarkdownNode): string {
    if ('value' in node) return node.value;
    if ('alt' in node) return node.alt ?? '';
    return 'children' in node ? node.children.map(plainLabel).join('') : '';
  }

  function walk(node: MarkdownNode) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    if (node.type === 'link' || node.type === 'linkReference') {
      const uri = node.type === 'link' ? node.url : definitions.get(node.identifier);
      if (uri && isArtifactLink(uri)) {
        const linkText = plainLabel(node);
        const label = artifactLabel(uri, linkText === uri ? undefined : linkText);
        const source = text.slice(start, end);
        const last = node.children.at(-1)?.position?.end.offset;
        const display = source.startsWith('[') && !source.includes('\n') && last !== undefined
          ? text.slice(start + 1, last) || displayMarkdownLabel(label)
          : displayMarkdownLabel(label);
        edits.push({ start, end, display: visit(label, uri, display) });
      }
      return; // The label of a normal link is not a separate attachment.
    }
    if (node.type === 'text') {
      const raw = text.slice(start, end);
      for (const match of raw.matchAll(standalone)) {
        const uri = match[2]!.replace(/[),.!?;:\]]+$/u, '');
        if (!isArtifactLink(uri)) continue;
        const offset = start + match.index + match[1]!.length;
        const label = artifactLabel(uri);
        edits.push({ start: offset, end: offset + uri.length, display: visit(label, uri, displayMarkdownLabel(label)) });
      }
    } else if ('children' in node) {
      node.children.forEach(walk);
    }
  }
  walk(root);

  if (!edits.length) return text;
  const parts: string[] = [];
  let offset = 0;
  for (const { start, end, display } of edits) {
    parts.push(text.slice(offset, start), display);
    offset = end;
  }
  return parts.join('') + text.slice(offset);
}

function artifactLabel(uri: string, title?: string) {
  return normalizeTerminalLine(title?.trim() || decodeURIComponent(uri.slice(uri.lastIndexOf('/') + 1)));
}

export function collectMessageArtifacts(entry: AgentMessageEntry): TuiArtifactLink[] {
  const artifacts = new Map<string, TuiArtifactLink>();
  mapProseArtifactLinks(entry.text, (label, uri, display) => {
    artifacts.set(uri, { uri, label });
    return display;
  });
  for (const { uri, title } of entry.deliverables ?? []) {
    if (isArtifactLink(uri) && !artifacts.has(uri)) artifacts.set(uri, { uri, label: artifactLabel(uri, title) });
  }
  return [...artifacts.values()];
}

export function inlineArtifactUris(text: string): ReadonlySet<string> {
  const uris = new Set<string>();
  mapProseArtifactLinks(text, (_label, uri, display) => { uris.add(uri); return display; });
  return uris;
}

export function hideInlineArtifactUris(text: string): string {
  return mapProseArtifactLinks(text, (_label, _uri, display) => display);
}

export function collectTimelineArtifacts(timeline: readonly AgentTimelineEntry[]) {
  const found = new Map<string, TuiArtifactLink>();
  for (let i = timeline.length - 1; i >= 0; i--) {
    const entry = timeline[i]!;
    if (entry.type !== 'message' || (entry.role !== 'assistant' && entry.role !== 'user')
      || entry.status === 'streaming') continue;
    for (const artifact of collectMessageArtifacts(entry)) {
      if (!found.has(artifact.uri)) found.set(artifact.uri, artifact);
    }
  }
  return [...found.values()];
}
