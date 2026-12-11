import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentMessageEntry } from '@pinpawo/agent-session';
import { collectMessageArtifacts, collectTimelineArtifacts, hideInlineArtifactUris } from './artifactLinks';
import { buildMessageDisplayLines } from '../timeline/messageDisplay';

const one = 'artifact://workspace/session/one/%E5%A4%B4%E5%9B%BE.png';
const two = 'artifact://workspace/session/two/%E5%A4%B4%E5%9B%BE.png';
const report: AgentMessageEntry = {
  type: 'message', role: 'assistant', status: 'completed', id: 'reply',
  text: `成果：[头图](${one})，普通参考：[Link](https://example.com/test)`,
  deliverables: [{ uri: one, title: '旧标题' }, { uri: two }],
};

test('show short labels and one attachment action without repeating a long URI', () => {
  assert.deepEqual(collectMessageArtifacts(report), [
    { label: '头图', uri: one }, { label: '头图.png', uri: two },
  ]);
  const display = buildMessageDisplayLines(report).map(line => line.text).join('\n');
  assert.match(display, /成果：头图/);
  assert.doesNotMatch(display, /artifact:\/\//);
  assert.match(display, /https:\/\/example.com\/test/);
  assert.match(display, /Attachments \(2\): 头图\.png · \/attachments/);
});

test('keep Markdown code and invalid references untouched', () => {
  const code = `Example \`[head](${one})\`\n~~~md\n[head](${one})\n~~~\n[invalid](artifact://workspace/%2e%2e/name)`;
  assert.equal(hideInlineArtifactUris(code), code);
  assert.deepEqual(collectMessageArtifacts({ ...report, text: code, deliverables: [] }), []);
  assert.deepEqual(collectMessageArtifacts({ ...report, text: `[A\\[B\\]](${one})`, deliverables: [] }),
    [{ label: 'A[B]', uri: one }]);
});

test('picker deduplicates by URI and does not pick up streamed or private messages', () => {
  assert.equal(collectTimelineArtifacts([report, { ...report, id: 'old' },
    { ...report, text: '', deliverables: [{ uri: 'artifact://workspace/session/private/secret.txt' }], role: 'subagent' },
    { ...report, text: '', deliverables: [{ uri: 'artifact://workspace/session/pending/draft.txt' }], status: 'streaming' },
  ]).length, 2);
});

test('same artifact URI is discovered in plain text, links, titles and nested list rows', () => {
  for (const text of [
    `下载：${one}。`, `<${one}>`, `[报告](${one} "最新报告")`,
    `[报告](<${one}> "最新报告")`, `1. 主组\n    - [报告](${one})`,
  ]) {
    assert.equal(collectMessageArtifacts({ ...report, text, deliverables: [] })[0]?.uri, one);
    assert.ok(!hideInlineArtifactUris(text).includes(one));
  }
});

test('do not rewrite or collect artifacts inside Markdown code or ordinary links', () => {
  for (const text of [
    'Example `` a ` ' + one + ' ` b ``.',
    '> ```text\n> ' + one + '\n> ```',
    `[提到 ${one} 的文档](https://example.com/guide)`,
    `[普通链接](https://example.com "提到 ${one}")`,
    `![预览 ${one}](https://example.com/image.png)`,
  ]) {
    assert.equal(hideInlineArtifactUris(text), text);
    assert.deepEqual(collectMessageArtifacts({ ...report, text, deliverables: [] }), []);
  }
});

test('resolve a reference link without rewriting its Markdown definition', () => {
  const definition = `[report]: ${one} "源文件"`;
  const text = `[报告][REPORT]\n\n${definition}`;
  assert.equal(hideInlineArtifactUris(text), `报告\n\n${definition}`);
  assert.deepEqual(collectMessageArtifacts({ ...report, text, deliverables: [] }), [
    { label: '报告', uri: one },
  ]);
  assert.equal(hideInlineArtifactUris(definition), definition);
  assert.deepEqual(collectMessageArtifacts({ ...report, text: definition, deliverables: [] }), []);
});

test('preserve surrounding Markdown when shortening attachment links', () => {
  const text = `> **[头图](${one})**\n\n| 附件 |\n| --- |\n| [另一个](${two}) |`;
  assert.equal(hideInlineArtifactUris(text), '> **头图**\n\n| 附件 |\n| --- |\n| 另一个 |');
  assert.deepEqual(collectMessageArtifacts({ ...report, text, deliverables: [] }), [
    { label: '头图', uri: one }, { label: '另一个', uri: two },
  ]);
});
