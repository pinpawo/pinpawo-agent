import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { buildEntryResolvedGoalContext } from './queue-root-runner';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { call, Script } from './queue-root-fixture';
import { setupTurn } from './queue-root-sessions';

for (const view of ['A', 'B', 'C'] as const) {
  test(`Supervisor goal view ${view} isolates injected data across entry, handoff and continuation`, async () => {
    const goal = randomUUID();
    // User text may even contain the same generated block. It must stay intact.
    const user = randomUUID() + '\n' + buildEntryResolvedGoalContext(goal);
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
      call('delegate_capability', { item: 'q1-1' }),
      new AIMessage(randomUUID()), new AIMessage(randomUUID()),
    ]);
    const delivery = randomUUID();
    const subagent = new Script([new AIMessage(delivery)]);
    const { runSupervisorRunner } = setupTurn('guard', act, 'q1', view);
    const graph = createOrchestratorGraph({
      checkpoint: new MemorySaver(), runSupervisorRunner, models: { act, answer, subagent },
    });
    const config = { configurable: { thread_id: randomUUID(), registry }, context: { hint } };
    const turn = (text: string) => graph.invoke(buildOrchestratorRunInput([new HumanMessage(text)]), config);
    const first = await turn(user);
    const next = await turn(followUp);
    assert.equal(act.inputs.length, 5);
    for (const [i, input] of act.inputs.entries()) {
      assert.ok(input.some(m => m.text === user));
      if (i === 4) assert.ok(input.some(m => m.text === followUp));
      const injected = input.filter(m => m.text !== user && m.text.includes(goal));
      assert.equal(injected.length, { A: 2, B: 1, C: 0 }[view]);
      assert.equal(input.at(-1)!.text.includes(goal), view !== 'C');
      assert.ok(input.some(m => m.text.includes(hint.instruction) && m.text.includes(description)));
      if (i >= 2) assert.ok(input.at(-1)!.text.includes(task.objective));
      if (i === 3) assert.ok(input.some(m => m.text.includes(document)));
      if (i >= 3) assert.ok(input.some(m => m.text.includes(delivery)));
    }
    assert.equal(first.runSupervisorState.goal, goal);
    assert.equal(next.runSupervisorState.goal, goal);
    assert.deepEqual(readCapabilityExecutions(next.messages).map(r => r.goal), [goal]);
    assert.ok(subagent.inputs[0].some(m => m.text.includes(goal) && m.text !== user));
    assert.ok(next.messages.some(m => m.text === user));
    assert.ok(!next.messages.some(m => m.text.includes(hint.instruction)));
  });
}
