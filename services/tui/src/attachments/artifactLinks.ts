import { parseArtifactUri } from '@pinpawo/agent-contracts';
import type { AgentMessageEntry, AgentTimelineEntry } from '@pinpawo/agent-session';
import { normalizeTerminalLine } from '../text/terminalText';

export type TuiArtifactLink = { uri: string; label: string };

export function isArtifactLink(uri: string): boolean {
  try { parseArtifactUri(uri); return true; } catch { return false; }
}

// Preserve Markdown spelling while removing the transport part of a link.
// Published paths percent-encode delimiters; accept balanced parentheses too.
const explicitLink = /(!?)\[((?:\\.|[^\]\\\n])*)\]\(\s*(?:<(artifact:\/\/[^\s<>]+)>|(artifact:\/\/(?:[^\s()<>]|\([^()\s<>]*\))+))(?:[ \t]+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\([^()]*\)))?[ \t]*\)/gu;
const standalone = /(^|[\s(（:：,，、;；])(?:<(artifact:\/\/[^\s<>]+)>|(artifact:\/\/[^\s<>「」“”。，、；！？，（）]+))/gu;
const listMarker = /^([ ]*)(?:[-+*]|\d+[.)])\s+/u;

function displayMarkdownLabel(uri: string) {
  return artifactLabel(uri).replace(/[\\`*_\[\]<>]/gu, '\\$&');
}

function mapProseArtifactLinks(text: string, visit: (label: string, uri: string) => string): string {
  let fence: { char: string; length: number } | undefined;
  let hasList = false;
  return text.split('\n').map(line => {
    const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = { char: marker[0]!, length: marker.length };
      else if (marker[0] === fence.char && marker.length >= fence.length) fence = undefined;
      return line;
    }
    if (fence) return line;
    const list = listMarker.exec(line);
    const nested = Boolean(list && hasList);
    if (/^(?: {4}|\t)/u.test(line) && !nested) return line;
    if (line.trim()) hasList = Boolean(list);
    // Mask inline code and all explicit Markdown links not handled by us.
    const parts = line.split(/(`+[^\n]*?`+)/gu);
    return parts.map((part, index) => {
      if (index % 2) return part;
      const literal: string[] = [];
      const remember = (value: string) => {
        literal.push(value);
        return `\u0000${literal.length - 1}\u0000`;
      };
      const links = part.replace(explicitLink, (full, image: string, label: string, angle: string, bare: string, offset: number) => {
        const uri = angle ?? bare;
        if (image || (offset > 0 && part[offset - 1] === '\\') || !isArtifactLink(uri)) return remember(full);
        return remember(visit(label || displayMarkdownLabel(uri), uri));
      });
      return links.replace(standalone, (full, prefix: string, angle: string, bare: string) => {
        const uri = angle ?? bare.replace(/[),.!?;:\]]+$/u, '');
        if (!isArtifactLink(uri)) return full;
        return prefix + visit(displayMarkdownLabel(uri), uri) + (angle ? '' : bare.slice(uri.length));
      }).replace(/\u0000(\d+)\u0000/gu, (full, position) => literal[Number(position)] ?? full);
    }).join('');
  }).join('\n');
}

function artifactLabel(uri: string, title?: string) {
  return normalizeTerminalLine(title?.trim() || decodeURIComponent(uri.slice(uri.lastIndexOf('/') + 1)));
}

export function collectMessageArtifacts(entry: AgentMessageEntry): TuiArtifactLink[] {
  const artifacts = new Map<string, TuiArtifactLink>();
  mapProseArtifactLinks(entry.text, (label, uri) => {
    artifacts.set(uri, { uri, label: artifactLabel(uri, label.replace(/\\([\\\[\]])/gu, '$1')) });
    return label;
  });
  for (const { uri, title } of entry.deliverables ?? []) {
    if (isArtifactLink(uri) && !artifacts.has(uri)) artifacts.set(uri, { uri, label: artifactLabel(uri, title) });
  }
  return [...artifacts.values()];
}

export function inlineArtifactUris(text: string): ReadonlySet<string> {
  const uris = new Set<string>();
  mapProseArtifactLinks(text, (label, uri) => { uris.add(uri); return label; });
  return uris;
}

export function hideInlineArtifactUris(text: string): string {
  return mapProseArtifactLinks(text, label => label);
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
