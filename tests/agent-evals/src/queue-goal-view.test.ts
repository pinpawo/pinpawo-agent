import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { queryAgentMessages } from '../../../packages/pet-agent/src/agent/messages';
import { isDelegationBriefingMessage } from '../../../packages/pet-agent/src/agent/orchestrator/delegation';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { call, dispatch, Script } from './queue-root-fixture';

test('Supervisor and Worker retain the latest explicit goal across implicit continuation without duplicating the briefing', async () => {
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
    assert.deepEqual(injected.map(m => m.id), ['goal:' + first.runId]);
    assert.equal(input.at(-1)!.text.includes(goal), false);
    assert.ok(input.some(m => m.text.includes(hint.instruction) && m.text.includes(description)));
    if (i >= 2) assert.ok(input.at(-1)!.text.includes(task.objective));
    if (i === 3) assert.ok(input.some(m => m.text.includes(document)));
    if (i >= 3) assert.ok(input.some(m => m.text.includes(delivery)));
  }
  const goals = queryAgentMessages(next.messages).goals('all').select().messages;
  assert.deepEqual(goals.map(m => [m.id, m.text]), [['goal:' + first.runId, goal]]);
  assert.deepEqual(readCapabilityExecutions(next.messages).map(r => r.execution.workItemId),
    [first.runSupervisorState.plan[0].id, first.runSupervisorState.plan[0].id]);
  assert.equal(subagent.inputs.length, 2);
  for (const input of subagent.inputs) {
    const rendered = queryAgentMessages(input).goals('all').select().messages;
    assert.deepEqual(rendered.map(m => m.id), [goals[0].id]);
    assert.ok(rendered[0].text.includes(goal));
    const [briefing] = input.filter(isDelegationBriefingMessage);
    assert.ok(briefing.text.includes(task.objective));
    assert.ok(!briefing.text.includes(goal) && !briefing.text.includes(followUp));
  }
  assert.ok(subagent.inputs[1].some(m => m.text === followUp));
  assert.ok(next.messages.some(m => m.text === user));
  assert.ok(!next.messages.some(m => m.text.includes(hint.instruction)));
});
