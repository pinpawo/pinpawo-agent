import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentMessageEntry } from '@pinpawo/agent-session';
import { collectMessageArtifacts, collectTimelineArtifacts } from './artifactLinks';
import { buildMessageDisplayLines } from '../timeline/messageDisplay';

const one = 'artifact://workspace/session/one/%E5%A4%B4%E5%9B%BE.png';
const two = 'artifact://workspace/session/two/%E5%A4%B4%E5%9B%BE.png';
const report: AgentMessageEntry = {
  type: 'message', role: 'assistant', status: 'completed', id: 'reply',
  text: '成果见附件。普通参考：[Link](https://example.com/test)',
  deliverables: [{ uri: one, title: '交付头图' }, { uri: one, title: 'Duplicate' }, { uri: two }],
};

test('show structured attachments using short labels and deduplicate by URI', () => {
  assert.deepEqual(collectMessageArtifacts(report), [
    { label: '交付头图', uri: one }, { label: '头图.png', uri: two },
  ]);
  const display = buildMessageDisplayLines(report).map(line => line.text).join('\n');
  assert.match(display, /成果见附件/);
  assert.doesNotMatch(display, /artifact:\/\//);
  assert.match(display, /\[Link\]\(https:\/\/example.com\/test\)/);
  assert.match(display, /Attachments \(2\): 交付头图 · 头图\.png · \/attachments/);
});

test('body URLs are not attachment declarations and the body is not rewritten', () => {
  const text = `旧消息：[头图](${one})`;
  const legacy = { ...report, text, deliverables: [] };
  assert.deepEqual(collectMessageArtifacts(legacy), []);
  assert.deepEqual(collectTimelineArtifacts([legacy]), []);
  assert.deepEqual(buildMessageDisplayLines(legacy), [{ text: `| ${text}`, tone: 'assistant' }]);
  assert.deepEqual(collectMessageArtifacts({ ...legacy, deliverables: [{ uri: two }] }),
    [{ uri: two, label: '头图.png' }]);
});

test('picker takes structured deliverables only from completed public messages', () => {
  assert.equal(collectTimelineArtifacts([report, { ...report, id: 'old' },
    { ...report, text: '', deliverables: [{ uri: 'artifact://workspace/session/private/secret.txt' }], role: 'subagent' },
    { ...report, text: '', deliverables: [{ uri: 'artifact://workspace/session/pending/draft.txt' }], status: 'streaming' },
    { ...report, text: '', deliverables: [{ uri: 'https://example.com/not-a-host-artifact' }], role: 'user' },
  ]).length, 2);
});
