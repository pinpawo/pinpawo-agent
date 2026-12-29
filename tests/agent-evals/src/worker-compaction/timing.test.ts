import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import './eval';
import { comparisonText } from '../delegation-receipt';
const { Script, call } = await import('../queue-root-fixture');
const { isDelegationBriefingMessage } = await import('../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing');
const { probeCarry } = await import('./carry-replay');
const { fixture } = await import('./fixture');
const { timingCase } = await import('./timing');

const seed = 'worker-timing';
const task = fixture('multi', seed);
for (const { shipment } of task.active) await task.tools[1].invoke({ shipment });
const issued = task.score('').effects;
const rows = task.active.map(({ shipment, seal }, i) => [shipment, seal, issued[i].receipt].join(' '));
const scope = (m: BaseMessage) => m.additional_kwargs.lc_source === 'eval_delegation_scope';

for (const scenario of ['current', 'late'] as const) {
  test(`timing arms preserve the same ${scenario} write across refresh and both new cuts`, async () => {
    const previous = scenario === 'late' ? 3 : 2;
    const markers = Array.from({ length: 4 }, () => randomUUID());
    const summaries = [2, previous, 3, 3].map((count, i) => [markers[i], ...rows.slice(0, count)].join('\n'));
    const answer = rows.map((row, i) => (i < previous ? '上次 ' : '本次 ') + row).join('\n');
    const histories = new Set<string>();
    let baseline: BaseMessage[][] | undefined;
    for (const [arm, recheck] of [['A', false], ['B', false], ['C', false], ['D', false], ['C', true]] as const) {
      const { base, brief, twoCuts, template } = timingCase(arm, scenario);
      assert.equal(base, scenario);
      // C's view annotation must not accumulate when the Worker chooses to read again.
      const extra = recheck ? [call('read_manifest', { cursor: task.cursors[3] })] : [];
      const model = new Script([...summaries.map(text => new AIMessage(text)), ...extra, new AIMessage(answer)]);
      const result = await probeCarry(seed, base, 'plain', model, {}, 13000, template,
        { arm: 'F', brief, twoCuts, askAttribution: true });
      assert.ok(result.passed);
      assert.equal(result.initialWrites, previous);
      assert.deepEqual(result.effects, issued);
      assert.equal(result.nextReads, 10 + extra.length);

      const { inputs } = model;
      assert.equal(inputs.length, 5 + extra.length);
      baseline ??= inputs;
      // The third receipt is a new tool result on exactly one side of the boundary.
      assert.deepEqual(inputs.flatMap((input, i) => input.some(m =>
        ToolMessage.isInstance(m) && m.text.includes(issued[2].receipt)) ? [i] : []), [scenario === 'late' ? 1 : 2]);
      assert.ok(!inputs[4].some(m => ToolMessage.isInstance(m) || (AIMessage.isInstance(m) && m.tool_calls?.length)));
      for (const [i, input] of inputs.entries()) {
        const reference: BaseMessage[] = baseline[Math.min(i, 4)];
        assert.equal(input[0].text === reference[0].text, arm !== 'D');
        if (i < 4) assert.equal(input.at(-1)!.text === reference.at(-1)!.text, arm !== 'B');
        const visible = input.filter(m => markers.some(id => m.text.includes(id)));
        assert.deepEqual(visible.map(m => m.text), summaries.slice(0, i).slice(-1));
        const inherited = i === 2;
        const labelled = arm === 'C' && i > 0 && !inherited;
        assert.equal(input.filter(scope).length, Number(labelled));
        if (!i) continue;
        const index = input.indexOf(visible[0]);
        assert.equal(index < input.findIndex(isDelegationBriefingMessage), inherited);
        if (labelled) assert.ok(scope(input[index - 1]) && HumanMessage.isInstance(input[index - 1]));
      }
      // Compare all setup inputs and the first free decision, excluding only the treatments.
      histories.add(JSON.stringify(inputs.slice(0, 5).map((input, i) =>
        input.slice(1, i < 4 ? -1 : undefined).filter(m => !scope(m)).map(m =>
          [m.type, m.name, comparisonText(m), AIMessage.isInstance(m) ? m.tool_calls : undefined]))));
    }
    assert.equal(histories.size, 1);
  });
}
