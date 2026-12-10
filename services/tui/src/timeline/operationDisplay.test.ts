import assert from 'node:assert/strict';
import test from 'node:test';
import stringWidth from 'string-width';
import type { AgentOperationEntry } from '@pinpawo/agent-session';
import {
  buildOperationDisplayLines,
  operationActivityText,
  OPERATION_OUTPUT_MAX_LINES,
} from './operationDisplay';
import { setTuiLocale } from '../i18n/locale';

// These expectations are written against the Chinese text table.
setTuiLocale('zh');

test('compact operation display shows summary then target without payload details', () => {
  const lines = buildOperationDisplayLines(operation({
    phase: 'completed',
    title: '打开网页',
    target: 'https://example.com',
    summary: '页面：Example Domain',
    blocks: [{ kind: 'text', text: 'status 200' }],
    operationSource: {
      provider: 'toolkit',
      name: 'browser',
      toolName: '打开网页',
    },
    raw: { output: 'Example Domain loaded' },
  }), 2_500, 120);

  assert.match(lines[0]!.text, /^打开网页 · 页面：Example Domain · https:\/\/example.com/);
  assert.doesNotMatch(lines[0]!.text, /status 200/);
  assert.match(lines[0]!.text, /（完成）$/);
  assert.equal(lines.length, 1);
});

test('compact shell activity puts the command before the cwd without changing canonical input', () => {
  const command = 'cd "/Users/me/project with spaces" && rg -n "SupervisorDecisionError" src';
  const entry = operation({
    phase: 'completed', target: '/Users/me/project with spaces', summary: command,
    operationSource: { provider: 'toolkit', name: 'local', toolName: 'run_shell' },
    raw: { input: { command }, output: 'evidence' },
  });
  assert.equal(operationActivityText(entry), 'run_shell · rg -n "SupervisorDecisionError" src · /Users/me/project with spaces');
  assert.equal((entry.raw?.input as { command: string }).command, command);
  const line = buildOperationDisplayLines({ ...entry, summary: command.repeat(10) }, 0, 240)[0]!;
  assert.ok(stringWidth(line.text) <= 104);
  assert.match(line.text, /（完成）$/);
});

test('failed authorization keeps its tools and explanation visible', () => {
  const lines = buildOperationDisplayLines(operation({
    kind: 'runtime.authorization', phase: 'failed', title: '授权失败',
    summary: 'run_shell',
    blocks: [{ kind: 'text', label: '原因', text: 'Authorization service unavailable' }],
  }), 0, 100);
  assert.ok(lines.some(line => line.text.includes('run_shell')));
  assert.ok(lines.some(line => line.text.includes('Authorization service unavailable')));
});

test('operation display bounds output, surfaces errors, and sanitizes controls', () => {
  const completed = buildOperationDisplayLines(operation({
    phase: 'completed',
    raw: {
      output: Array.from(
        { length: 10 },
        (_, index) => `line ${index + 1}`,
      ).join('\n'),
    },
  }), 3_500, 40);
  const failed = buildOperationDisplayLines(operation({
    phase: 'failed',
    raw: { error: 'permission\tdenied\x1B' },
  }), 3_500, 40);

  assert.equal(completed.length, 1);
  assert.ok(failed.some((line) => (
    line.text.includes('permission  denied�')
    && line.tone === 'removed'
  )));
  assert.ok([...completed, ...failed].every((line) => (
    stringWidth(line.text) <= 40
  )));
});

test('completed inspection shows the warning without classifying it as a failure', () => {
  const output = 'Warning: inspect_shell 未执行该命令。需要执行时改用 run_shell。';
  const lines = buildOperationDisplayLines(operation({
    phase: 'completed',
    raw: { output },
  }), 0, 120);
  assert.equal(lines.length, 2);
  assert.equal(lines[1]?.tone, 'warning');
  assert.ok(lines[1]?.text.includes('run_shell'));
});

test('operation display exposes bounded diff blocks with tones', () => {
  const lines = buildOperationDisplayLines(operation({
    phase: 'completed',
    kind: 'local.apply_patch',
    target: 'src/example.ts',
    blocks: [{ kind: 'diff', format: 'unified', text: [
          '*** Begin Patch',
          '*** Update File: src/example.ts',
          '@@',
          '-const value = 1;',
          '+const value = 2;',
          '*** End Patch',
        ].join('\n') }],
    raw: {
      output: JSON.stringify({ ok: true, appliedHunks: [1] }),
    },
  }), 3_500, 80);

  assert.ok(lines.some((line) => (
    line.text === '  -const value = 1;'
    && line.tone === 'removed'
  )));
  assert.ok(lines.some((line) => (
    line.text === '  +const value = 2;'
    && line.tone === 'added'
  )));
  assert.ok(lines.every((line) => stringWidth(line.text) <= 80));
});

test('a truncated diff block keeps its marker in the timeline, even past the line budget', () => {
  for (const count of [3, 200]) {
    const lines = buildOperationDisplayLines(operation({
      phase: 'completed',
      kind: 'local.apply_patch',
      target: 'src/example.ts',
      blocks: [{
        kind: 'diff',
        format: 'v4a',
        text: Array.from({ length: count }, (_, index) => `+line ${index}`).join('\n'),
        truncated: true,
      }],
      raw: { output: JSON.stringify({ ok: true }) },
    }), 0, 80);
    assert.equal(lines.at(-1)?.text, '  …（内容已截断）', `${count} lines`);
  }
});

test('completed tools that return errors still show their diagnostic payload', () => {
  for (const output of ['Error: file not found', JSON.stringify({ status: 'timeout', message: 'Process terminated' }), { ok: false, message: 'Patch failed' }]) {
    const lines = buildOperationDisplayLines(operation({ phase: 'completed', raw: { output } }), 0, 100);
    assert.ok(lines.length > 1);
    assert.ok(lines.slice(1).every(line => line.tone === 'removed'));
  }
});

test('operation display exposes raw failures after the diff block', () => {
  const lines = buildOperationDisplayLines(operation({
    phase: 'failed',
    kind: 'local.apply_patch',
    target: 'src/example.ts',
    blocks: [{ kind: 'diff', format: 'unified', text: [
          '*** Begin Patch',
          '*** Update File: src/example.ts',
          '@@',
          '-const value = 1;',
          '+const value = 2;',
          '*** End Patch',
        ].join('\n') }],
    raw: {
      output: JSON.stringify({
        ok: false,
        code: 'context_not_found',
        message: 'Patch context did not match.',
      }),
    },
  }), 3_500, 100);

  assert.ok(lines.some((line) => line.text === '  -const value = 1;' && line.tone === 'removed'));
  assert.ok(lines.some((line) => line.text === '  +const value = 2;' && line.tone === 'added'));
  assert.ok(lines.some((line) => (
    line.text.includes('{"ok":false,"code":"context_not_found","message":"Patch context did not match."}')
    && line.tone === 'removed'
  )));
});

test('operation display keeps running and terminal phases distinct', () => {
  const running = buildOperationDisplayLines(operation({
    phase: 'updated',
    startedAt: 1_500,
  }), 3_500, 80)[0]!.text;
  const interrupted = buildOperationDisplayLines(operation({
    phase: 'interrupted',
  }), 3_500, 80)[0]!.text;

  assert.match(running, /进行中/);
  assert.match(interrupted, /已中断/);
});

test('operation display renders structured authorization details without raw field labels', () => {
  const lines = buildOperationDisplayLines(operation({
    kind: 'runtime.authorization',
    title: '自动授权 · 2 项操作',
    phase: 'completed',
    summary: 'shell · which · shell · version',
    blocks: [{ kind: 'text', label: '原因', text: 'Both actions are read-only observations.' }],
    operationSource: {
      provider: 'runtime',
      name: 'global_review_policy',
    },
  }), 3_500, 100);

  assert.deepEqual(lines, [{ text: '自动授权 · 2 项操作（完成）', tone: 'muted' }]);
});

function operation(
  overrides: Partial<AgentOperationEntry>,
): AgentOperationEntry {
  return {
    id: 'operation',
    type: 'operation',
    requestId: 'request',
    operationKey: 'operation',
    kind: 'tool',
    title: 'Read file',
    phase: 'started',
    ...overrides,
  };
}
