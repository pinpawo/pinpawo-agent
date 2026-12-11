import { parseArtifactUri } from '@pinpawo/agent-contracts';
import type { AgentMessageEntry, AgentTimelineEntry } from '@pinpawo/agent-session';
import { normalizeTerminalLine } from '../text/terminalText';

export type TuiArtifactLink = { uri: string; label: string };

export function isArtifactLink(uri: string): boolean {
  try { parseArtifactUri(uri); return true; } catch { return false; }
}

function artifactLabel(uri: string, title?: string) {
  return normalizeTerminalLine(title?.trim() || decodeURIComponent(uri.slice(uri.lastIndexOf('/') + 1)));
}

export function collectMessageArtifacts(entry: AgentMessageEntry): TuiArtifactLink[] {
  const artifacts = new Map<string, TuiArtifactLink>();
  for (const { uri, title } of entry.deliverables ?? []) {
    if (isArtifactLink(uri) && !artifacts.has(uri)) artifacts.set(uri, { uri, label: artifactLabel(uri, title) });
  }
  return [...artifacts.values()];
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
