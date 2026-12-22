import assert from 'node:assert/strict';
import test from 'node:test';
import { SUBAGENT_BUDGET_HANDOFF_PROMPT } from '../../../../packages/pet-agent/src/subagent/prompts/templates/budgetHandoff.prompt';
import { arms, replaceDelivery, workerInput, wording } from './handoff-wording';
import { digest } from './supervisor-boundary';
import type { Recorded } from './supervisor-cut';

test('the two interventions compose independently and preserve the complete request outside the instruction', () => {
  const instruction = SUBAGENT_BUDGET_HANDOFF_PROMPT.render({ budget: 'limit-42', finalInstruction: 'final-42' });
  const notice = { reason: 'context_window', phase: 'finalize', iteration: 17, instruction };
  const records: Recorded[] = [
    { type: 'system', content: 'role' },
    { type: 'human', content: 'task' },
    { type: 'ai', content: '', tool_calls: [{ name: 'read_manifest', args: { cursor: 'C' }, id: 'r' }], invalid_tool_calls: [] },
    { type: 'tool', name: 'read_manifest', content: 'evidence', tool_call_id: 'r', status: 'success' },
    { type: 'ai', content: '', tool_calls: [{ name: 'runtime_budget_status', args: {}, id: 'b' }], invalid_tool_calls: [] },
    { type: 'tool', name: 'runtime_budget_status', content: JSON.stringify(notice), tool_call_id: 'b', status: 'success' },
  ];
  const original = digest(records);
  const views = arms.map(arm => workerInput(records, arm));
  assert.equal(digest(views[0]), original);
  assert.equal(new Set(views.map(digest)).size, 4);
  for (const view of views) {
    const last = view.at(-1)!;
    const value = JSON.parse(last.text);
    assert.ok(value.instruction.includes('limit-42') && value.instruction.includes('final-42'));
    last.content = JSON.stringify({ ...value, instruction });
    assert.equal(digest(view), original);
  }
  assert.equal(wording(wording(instruction, 'B'), 'C'), wording(instruction, 'D'));
  assert.equal(digest(records), original);
});

test('pair by the delegation, not text or position, and reject ambiguous history', () => {
  const delivery = (id: string, text: string) => ({
    type: 'tool', name: 'delegate_capability', delegationId: id, tool_call_id: 'call-' + id,
    content: JSON.stringify({ status: 'ok', delivery: { scope: { delegationId: id }, text } }),
  });
  const original = [delivery('one', 'same'), delivery('two', 'same')];
  const next = replaceDelivery(original, 'two', 'new');
  assert.deepEqual(next, [delivery('one', 'same'), delivery('two', 'new')]);
  assert.deepEqual(original[1], delivery('two', 'same'));
  assert.throws(() => replaceDelivery(original, 'absent', 'new'));
  assert.throws(() => replaceDelivery([...original, original[1]], 'two', 'new'));
});
