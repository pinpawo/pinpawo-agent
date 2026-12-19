import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { isDelegationBriefingMessage } from '../../../packages/pet-agent/src/agent/orchestrator/delegation';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { call, dispatch, Script } from './queue-root-fixture';

test('Supervisor omits separate goal injections at entry, handoff and continuation', async () => {
  const goal = randomUUID();
  // User-authored content with the same value must still survive unchanged.
  const user = randomUUID() + '\n' + goal;
  const followUp = randomUUID();
  const hint = { source: randomUUID(), instruction: randomUUID() };
  const task = { capability: 'lookup', objective: randomUUID() };
  const description = randomUUID();
  const document = randomUUID();
  const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
    name: task.capability, description, uses: [],
    instructions: defineInstructionDocument({ content: document }),
  }] });
  const answer = new Script([call('plan_request', { goal }), call('continue')]);
  const act = new Script([
    call('capability_details', { names: [task.capability] }),
    call('update_plan', { add: [task] }),
    dispatch('lookup'),
    new AIMessage(randomUUID()), dispatch('lookup'), new AIMessage(randomUUID()),
  ]);
  const delivery = randomUUID();
  const subagent = new Script([new AIMessage(delivery), new AIMessage(randomUUID())]);
  const graph = createOrchestratorGraph({
    checkpoint: new MemorySaver(), models: { act, answer, subagent },
  });
  const config = { configurable: { thread_id: randomUUID(), registry }, context: { hint } };
  const turn = (text: string) => graph.invoke(buildOrchestratorRunInput([new HumanMessage(text)]), config);
  const first = await turn(user);
  const next = await turn(followUp);
  assert.equal(act.inputs.length, 6);
  for (const [i, input] of act.inputs.entries()) {
    assert.ok(input.some(m => m.text === user));
    if (i >= 4) assert.ok(input.some(m => m.text === followUp));
    const injected = input.filter(m => m.text !== user && m.text.includes(goal));
    assert.equal(injected.length, 0);
    assert.equal(input.at(-1)!.text.includes(goal), false);
    assert.ok(input.some(m => m.text.includes(hint.instruction) && m.text.includes(description)));
    if (i >= 2) assert.ok(input.at(-1)!.text.includes(task.objective));
    if (i === 3) assert.ok(input.some(m => m.text.includes(document)));
    if (i >= 3) assert.ok(input.some(m => m.text.includes(delivery)));
  }
  assert.equal(first.runSupervisorState.goal, goal);
  assert.equal(next.runSupervisorState.goal, goal);
  assert.deepEqual(readCapabilityExecutions(next.messages).map(r => r.goal), [goal, followUp]);
  const latest = subagent.inputs[1].filter(isDelegationBriefingMessage).at(-1);
  assert.ok(latest);
  assert.ok(latest.text.includes(followUp));
  assert.ok(!latest.text.includes(goal));
  assert.ok(subagent.inputs[0].some(m => m.text.includes(goal) && m.text !== user));
  assert.ok(next.messages.some(m => m.text === user));
  assert.ok(!next.messages.some(m => m.text.includes(hint.instruction)));
});
