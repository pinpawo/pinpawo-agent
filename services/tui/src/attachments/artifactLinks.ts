import { parseArtifactUri } from '@pinpawo/agent-contracts';
import type { AgentMessageEntry, AgentTimelineEntry } from '@pinpawo/agent-session';
import { normalizeTerminalLine } from '../text/terminalText';

export type TuiArtifactLink = { uri: string; label: string };

export function isArtifactLink(uri: string): boolean {
  try { parseArtifactUri(uri); return true; } catch { return false; }
}

// A delimiter in a published filename is normally percent encoded. Preserve
// balanced literal parentheses that occur in references from older replies.
const inlineArtifactLink = /\[((?:\\.|[^\]\\\n])+)\]\((artifact:\/\/(?:[^\s()<>]|\([^()\s<>]*\))+)\)/gu;

function mapProseArtifactLinks(text: string, visit: (label: string, uri: string) => string): string {
  let fence: { char: string; length: number } | undefined;
  return text.split('\n').map(line => {
    const marker = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = { char: marker[0]!, length: marker.length };
      else if (marker[0] === fence.char && marker.length >= fence.length) fence = undefined;
      return line;
    }
    if (fence || /^(?: {4}|\t)/u.test(line)) return line;
    // Inline code, escaped links and image syntax are not actionable links.
    return line.split(/(`+[^\n]*?`+)/gu).map((part, index) => index % 2 ? part : part.replace(
      inlineArtifactLink, (full, label: string, uri: string, offset: number) =>
        offset > 0 && /[!\\]/u.test(part[offset - 1]!) || !isArtifactLink(uri) ? full : visit(label, uri),
    )).join('');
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
