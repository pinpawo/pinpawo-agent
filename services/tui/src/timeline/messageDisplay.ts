import type { AgentMessageEntry, AgentMessageToolCall, AgentTimelineEntry } from '@pinpawo/agent-session';
import { collectMessageArtifacts, hideInlineArtifactUris, inlineArtifactUris, isArtifactLink } from '../attachments/artifactLinks';
import { normalizeAssistantMessageMarkdown } from '../text/messageMarkdown';
import { formatSubagentProtocolMessage } from './subagentProtocolDisplay';
import { truncateTerminalLine } from '../text/terminalText';
import { noticeText, tuiText } from '../i18n/text';

export type MessageDisplayTone =
  | 'assistant'
  | 'assistant-label'
  | 'system'
  | 'user'
  | 'user-label'
  | 'subagent'
  | 'removed'
  | 'muted'
  | 'tool-call';

export type MessageDisplayLine = {
  text: string;
  tone: MessageDisplayTone;
};

export function buildMessageDisplayLines(
  entry: AgentMessageEntry,
  options: { toolCallDetail?: boolean; artifactDetails?: boolean } = {},
): MessageDisplayLine[] {
  const timestamp = entry.updatedAt ?? entry.createdAt;
  const timestampLabel = timestamp
    ? `[${formatMessageTimestamp(timestamp)}]`
    : '';

  switch (entry.role) {
    case 'system':
      return logicalLines(noticeText(entry.notice, entry.text)).map((line, index) => ({
        text: index === 0
          ? joinLabel('system', line)
          : `       ${line}`,
        tone: 'system',
      }));
    case 'user':
      return [
        ...timestampLine(timestampLabel, 'user-label'),
        ...logicalLines(entry.text).map((line) => ({
          // Align user text with the two-cell gutter used by rich agent
          // messages while keeping its timestamp aligned with every entry.
          text: `  ${line}`,
          tone: 'user' as const,
        })),
        ...buildDeliverableDisplayLines(entry, 'user', options.artifactDetails),
      ];
    case 'assistant':
      return [
        // Only the user's own messages carry a timestamp: it marks each turn
        // the user started, and everything after it belongs to that turn.
        ...(entry.text.trim() || !entry.toolCalls?.length ? logicalLines(
          normalizeAssistantMessageMarkdown(hideInlineArtifactUris(entry.text)),
        ).map((line) => ({
          text: `| ${line}`,
          tone: 'assistant' as const,
        })) : []),
        ...(options.toolCallDetail ? buildToolCallDetailLines(entry) : buildToolCallDisplayLines(entry)),
        ...buildDeliverableDisplayLines(entry, 'assistant', options.artifactDetails),
      ];
    case 'subagent':
      return [];
  }
}

/** Artifact references belong to the local attachment picker, not to the terminal URL bar. */
export function buildDeliverableDisplayLines(entry: AgentMessageEntry, tone: MessageDisplayTone = 'assistant', artifactDetails = false): MessageDisplayLine[] {
  const prefix = tone === 'user' ? '  ' : '| ';
  const artifacts = entry.status === 'completed' ? collectMessageArtifacts(entry) : [];
  const inline = artifacts.length ? inlineArtifactUris(entry.text) : null;
  const extra = artifacts.filter(item => !inline?.has(item.uri)).map(item => item.label).slice(0, 3);
  const label = extra.length ? `: ${extra.join(' · ')}` : '';
  return [
    ...(artifactDetails ? artifacts.map(({ label, uri }) => ({ text: `${prefix}${label}: ${uri}`, tone })) : artifacts.length ? [{
      text: `${prefix}Attachments (${artifacts.length})${label} · /attachments`,
      tone: 'muted' as const,
    }] : []),
    ...(entry.deliverables ?? []).filter(item => !isArtifactLink(item.uri)).map(item => ({
      text: `${prefix}${item.title ? `${item.title}: ` : ''}${item.uri}`,
      tone,
    })),
  ];
}

/**
 * An assistant message in which the agent itself called tools. Its calls head
 * the work they started: the operations that follow are their content.
 */
export function isToolCallMessageEntry(entry: AgentTimelineEntry): entry is AgentMessageEntry {
  return entry.type === 'message' && entry.role === 'assistant' && Boolean(entry.toolCalls?.length);
}

/** A message that only calls tools: no words for the user, just the step. */
export function isToolCallStep(entry: AgentTimelineEntry): entry is AgentMessageEntry {
  return isToolCallMessageEntry(entry) && !entry.text.trim();
}

/** Whether any of the message's calls still has work coming. */
export function hasOpenToolCalls(entry: { toolCalls?: readonly AgentMessageToolCall[] }) {
  return entry.toolCalls?.some(call => call.status === 'running') ?? false;
}

/**
 * One line per call: its title, plus the outcome when it did not complete. A
 * running or completed call shows the title alone, so the line the transcript
 * commits while it runs never has to be rewritten. A failed call's result
 * follows its outcome, since that is the reason the step stopped.
 */
export function buildToolCallDisplayLines(entry: AgentMessageEntry): MessageDisplayLine[] {
  return (entry.toolCalls ?? []).flatMap(call => [
    // A call that ended badly is reported on a row of its own after its work,
    // so that row names the step and its outcome; the preview is above.
    toolCallOutcome(call.status)
      ? { text: `▸ ${toolCallLabel(call)}${tuiText().statusSuffix(toolCallOutcome(call.status))}`, tone: call.status === 'failed' ? 'removed' as const : 'system' as const }
      : { text: `▸ ${toolCallTitle(call)}`, tone: 'tool-call' as const },
    ...(call.status === 'failed' ? toolCallErrorLines(call.error) : []),
  ]);
}

/**
 * A call as one line: what the step is, then a glimpse of what it was given.
 * Handoff arguments (Entry's restated goal, Supervisor's briefing) are
 * instructions for the next agent, so the line names the step first and keeps
 * the argument to a short, single-line preview; the transcript (PageUp) holds
 * it in full.
 */
export function toolCallTitle(call: Pick<AgentMessageToolCall, 'name' | 'args'>) {
  const label = toolCallLabel(call);
  const subject = toolCallSubject(call);
  return subject ? `${label} · ${truncateTerminalLine(subject.replace(/\s+/g, ' ').trim(), TOOL_CALL_SUBJECT_WIDTH)}` : label;
}

/**
 * The full text behind each call's line, for the transcript (PageUp): what the
 * call was given and, when it failed, everything it returned.
 */
export function buildToolCallDetailLines(entry: AgentMessageEntry): MessageDisplayLine[] {
  return (entry.toolCalls ?? []).flatMap(call => [
    {
      text: `▸ ${toolCallLabel(call)}${toolCallOutcome(call.status) ? tuiText().statusSuffix(toolCallOutcome(call.status)) : ''}`,
      tone: 'tool-call' as const,
    },
    ...indent(TOOL_CALL_DETAIL[call.name]?.(call.args) ?? JSON.stringify(call.args, null, 2))
      .map(text => ({ text, tone: 'assistant' as const })),
    ...(call.status === 'failed' && call.error?.trim()
      ? indent(call.error.trim(), 4).map((text, index) => ({ text: index === 0 ? `  ⎿ ${text.trimStart()}` : text, tone: 'removed' as const }))
      : []),
  ]);
}

function toolCallLabel(call: Pick<AgentMessageToolCall, 'name'>) {
  const labels: Record<string, string> = tuiText().toolCallLabel;
  return labels[call.name] ?? call.name;
}

const TOOL_CALL_DETAIL: Record<string, (args: Record<string, unknown>) => string | null> = {
  delegate_capability: args => typeof args.briefing === 'string' ? args.briefing : null,
  plan_request: args => typeof args.goal === 'string' ? args.goal : null,
};

const TOOL_CALL_SUBJECT_WIDTH = 48;
const TOOL_CALL_ERROR_MAX_LINES = 6;
// A tool's error can be one long line (a JSON result); inline, each line is
// cut so the reason stays a few rows on a narrow terminal. PageUp keeps it whole.
const TOOL_CALL_ERROR_LINE_WIDTH = 160;

function toolCallSubject(call: Pick<AgentMessageToolCall, 'name' | 'args'>) {
  const detail = TOOL_CALL_DETAIL[call.name]?.(call.args);
  // A briefing often opens with a Markdown heading ("## 任务"); the first line
  // with content says more.
  return detail?.split('\n').map(line => line.trim()).find(line => line && !/^#{1,6}(\s|$)/.test(line)) ?? null;
}

function toolCallErrorLines(error: string | undefined): MessageDisplayLine[] {
  const lines = error?.trim() ? error.trim().split('\n') : [];
  const visible = lines.slice(0, TOOL_CALL_ERROR_MAX_LINES);
  const hidden = lines.length - visible.length;
  return [
    ...visible.map((line, index) => ({
      text: `${index === 0 ? '  ⎿ ' : '    '}${truncateTerminalLine(line, TOOL_CALL_ERROR_LINE_WIDTH)}`,
      tone: 'muted' as const,
    })),
    ...(hidden > 0 ? [{ text: `    … +${hidden} lines`, tone: 'muted' as const }] : []),
  ];
}

function indent(text: string, width = 2) {
  return text.split('\n').map(line => `${' '.repeat(width)}${line}`);
}

/** Only an ended call that did not complete shows its outcome. */
function toolCallOutcome(status: AgentMessageToolCall['status']) {
  return status === 'failed' || status === 'interrupted' ? tuiText().outcome[status] : '';
}

export function subagentDisplayText(text: string) {
  return formatSubagentProtocolMessage(text) ?? text;
}

export function formatMessageTimestamp(timestamp: string) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  return date.toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function logicalLines(text: string) {
  return text.split('\n').map((line) => line || ' ');
}

function joinLabel(...parts: string[]) {
  return parts.filter(Boolean).join(' ');
}

function timestampLine(
  timestampLabel: string,
  tone: Extract<
    MessageDisplayTone,
    'assistant-label' | 'subagent' | 'user-label'
  >,
): MessageDisplayLine[] {
  return timestampLabel ? [{ text: timestampLabel, tone }] : [];
}
