import './eval';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, SystemMessage } from '@langchain/core/messages';
import type { Snapshot } from './paired';
import { comparisonText } from '../delegation-receipt';
import type { Recap, TaskArm } from './task-view';

const { call, Script } = await import('../queue-root-fixture');
const { probeCarry } = await import('./carry-replay');
const { fixture } = await import('./fixture');
const { factPrompts } = await import('./prompts');
const { taskGoals, taskView } = await import('./task-view');
const { isDelegationBriefingMessage, materializeDelegation } =
  await import('../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing');

test('only the Worker task changes across frozen cuts and a later live cut retains its own new evidence', async () => {
  const seed = 'matched-recaps';
  const task = fixture('multi', seed);
  const snapshot: Snapshot = {};
  const setup = { arm: 'F', twoCuts: true, askAttribution: true } as const;
  const outputs = ['last batch', 'new batch'];
  const source = new Script(['history', ...outputs, 'answer'].map(text => new AIMessage(text)));
  const base = await probeCarry(seed, 'current', 'tail', source, snapshot, 13000, factPrompts.direct, setup);
  const recaps: Recap[] = outputs.map((output, i) => ({ input: source.inputs[i + 1][0].text, output }));
  const hashes = new Set<string>();
  const delegations = new Set<string>();
  for (const arm of Object.keys(taskGoals) as TaskArm[]) {
    const earlier = call('read_manifest', { cursor: task.cursors[1] });
    const read = call('read_manifest', { cursor: task.cursors[2] });
    read.usage_metadata = { input_tokens: 11200, output_tokens: 10, total_tokens: 11210 };
    const model = new Script([
      earlier, read, new AIMessage(read.tool_calls![0].id!),
      new AIMessage('answer'),
    ]);
    const result = await probeCarry(seed, 'current', 'tail', model, snapshot, 13000, factPrompts.direct,
      { ...setup, task: { arm, recaps } });
    assert.equal(result.cuts, 4);
    assert.equal(result.nextReads, 12);
    assert.deepEqual(result.effects, base.effects);
    assert.ok(result.taskInput);
    hashes.add(result.taskInput);
    const [start, , recap, end] = model.inputs;
    const delegation = start.find(isDelegationBriefingMessage)!;
    delegations.add(delegation.text);
    assert.equal(end.find(isDelegationBriefingMessage)?.text, delegation.text);
    const other = (ms: typeof start) => ms.filter(m => !isDelegationBriefingMessage(m)).map(comparisonText);
    assert.deepEqual(other(start), other(source.inputs.at(-1)!));
    assert.ok(recap[0].text.includes(earlier.tool_calls![0].id!));
    assert.ok(!recap[0].text.includes(read.tool_calls![0].id!));
    assert.ok(end.some(m => m.text.includes(read.tool_calls![0].id!)));
    if (arm === 'A') assert.equal(delegation.text, source.inputs.at(-1)!.find(isDelegationBriefingMessage)?.text);
  }
  assert.equal(hashes.size, 1);
  assert.equal(delegations.size, 3);
  // Moving the third registration to the previous delegation invalidates both cached recaps.
  await assert.rejects(probeCarry(seed, 'late', 'tail', new Script([]), snapshot, 13000, factPrompts.direct,
    { ...setup, task: { arm: 'C', recaps } }), /Unmatched setup compression/);
});

test('the normalized input retains tool descriptions, the system message and the user briefing', () => {
  function signature(briefing: string, system: string, description: string) {
    const view = taskView('C', briefing, []);
    const original = materializeDelegation({ task: taskGoals.A, briefing });
    const projected = view.render([original]);
    assert.equal(original.id, projected[0].id);
    assert.notEqual(original.text, projected[0].text);
    view.observe(new SystemMessage(system), projected, [{ type: 'function', function: { name: 'read', description } }]);
    return view.input;
  }
  const base = signature('a', 'b', 'c');
  assert.notEqual(signature('x', 'b', 'c'), base);
  assert.notEqual(signature('a', 'x', 'c'), base);
  assert.notEqual(signature('a', 'b', 'x'), base);
});
