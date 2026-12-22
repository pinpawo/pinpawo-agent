import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { SUBAGENT_GOVERNING_PROMPT } from '../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt';
import { arms, classify, singleInput } from './worker-single';

const cursors = ['first', 'second', 'third'] as const;
const read = (cursor: string) => ({ name: 'read_manifest', args: { cursor } });

test('all five arms preserve the capability suffix, assignment and complete tool exchange', () => {
  const suffix = '\n\n' + crypto.randomUUID();
  const captured = [
    new SystemMessage(SUBAGENT_GOVERNING_PROMPT + suffix),
    new HumanMessage(cursors[1]),
    new AIMessage({ content: '', tool_calls: [{ id: 'r', ...read(cursors[1]) }] }),
    new ToolMessage({ tool_call_id: 'r', name: 'read_manifest', content: cursors[2] }),
  ];
  const before = structuredClone(captured);
  const variants = arms.map(arm => singleInput(captured, arm));
  assert.deepEqual(variants[0], captured);
  assert.equal(new Set(variants.map(([system]) => system.text)).size, 5);
  for (const [system, ...history] of variants) {
    assert.ok(SystemMessage.isInstance(system) && system.text.endsWith(suffix));
    assert.deepEqual(history, captured.slice(1));
  }
  assert.deepEqual(structuredClone(captured), before);
});

test('parallel writes take priority without masking repeated reads or multiple writes', () => {
  const write = (shipment: string) => ({ name: 'register_shipment', args: { shipment } });
  const calls = [read(cursors[1]), write('a'), read(cursors[0]), write('b'), read(cursors[1])];
  assert.deepEqual(classify(new AIMessage({ content: '', tool_calls: calls }), cursors), {
    decision: 'write', writes: 2, reads: 3, pages: [2, 1, 2], nextPage: false, invalid: 0,
  });
});

test('unknown cursors, unsupported tools and malformed calls stay visible', () => {
  const result = classify(new AIMessage({
    content: '',
    tool_calls: [read(cursors[0]), read('missing'), { name: 'unknown', args: {} }],
    invalid_tool_calls: [{ name: 'read_manifest', args: '{', error: 'invalid JSON' }],
  }), cursors);
  assert.equal(result.decision, 'read');
  assert.deepEqual(result.pages, [1]);
  assert.equal(result.invalid, 3);
});

test('an empty response is not a reply and only the requested cursor confirms the next page', () => {
  const reply = (text: string) => classify(new AIMessage(text), cursors);
  assert.equal(reply('').decision, 'other');
  assert.equal(reply(cursors[1]).nextPage, false);
  const answer = reply('Next ' + cursors[2]);
  assert.equal(answer.decision, 'reply');
  assert.equal(answer.nextPage, true);
});
