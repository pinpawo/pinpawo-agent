import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { BaseMessage } from '@langchain/core/messages';
import { installViews } from '../overlay';

const arms = ['A', 'B', 'C', 'D'] as const;
if (process.argv[2] === '--probe') {
  const arm = arms.find(a => a === process.argv[3]);
  assert.ok(arm);
  installViews(arm);
  const { AIMessage, HumanMessage, ToolMessage } = await import('@langchain/core/messages');
  const { MemorySaver } = await import('@langchain/langgraph');
  const { getAgentMessageLane: lane, getAgentMessageMetadata: meta, isEntryRoutingMessage } =
    await import('../../../../../packages/pet-agent/src/agent/messages');
  const { createOrchestratorGraph } = await import('../../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph');
  const { buildOrchestratorRunInput } = await import('../../../../../packages/pet-agent/src/agent/orchestrator/state');
  const { Script, call, dispatch, fixture, compactionHistory } = await import('../../queue-root-fixture');

  // Four distinct goals separate latest, latest three and all. The last item stays pending.
  const turns = [1, 2, 3, 4].map(n => ({ goal: 'scope-' + n, task: 'task-' + n,
    input: buildOrchestratorRunInput([new HumanMessage('request-' + n)]) }));
  const answer = new Script([call('continue'), ...turns.map(t => call('plan_request', { goal: t.goal })), call('continue')]);
  const act = new Script([...turns.flatMap(t => [
    call('update_plan', { add: [{ capability: 'north', objective: t.task }] }), dispatch('north'), new AIMessage('reply'),
  ]), dispatch('north'), new AIMessage('reply')]);
  const subagent = new Script([...turns.slice(0, -1).map(() => new AIMessage('done')),
    call('issue_north'), new AIMessage('done'), new AIMessage('resumed')]);
  const observe = new Script([new AIMessage('summary')]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: { answer, act, subagent, observe },
    contextWindowTokens: 12_000, subagentContextWindowTokens: 128_000 });
  const config = { configurable: { thread_id: arm, registry: fixture(arm, []) } };
  for (const { input } of turns) await graph.invoke(input, config);

  const retry = answer.inputs[1].filter(isEntryRoutingMessage);
  assert.deepEqual(retry.map(m => meta(m).runId), [turns[0].input.runId, turns[0].input.runId]);
  assert.ok(AIMessage.isInstance(retry[0]) && ToolMessage.isInstance(retry[1]));
  assert.equal(retry[0].tool_calls?.[0].id, retry[1].tool_call_id);
  const entry = answer.inputs.at(-1)!;
  assert.equal(entry.some(isEntryRoutingMessage), arm === 'A');
  const snapshot = entry.find(m => m.text.includes(turns[2].task));
  assert.ok(snapshot);
  assert.equal(snapshot.text.includes(turns[2].goal), arm === 'A');

  const goalRuns = (messages: BaseMessage[]) => messages.filter(m => lane(m) === 'goal').map(m => meta(m).runId);
  const count = { A: 1, B: 1, C: 3, D: turns.length }[arm];
  const expected = turns.slice(-count).map(t => t.input.runId);
  const worker = subagent.inputs.at(-1)!;
  assert.deepEqual(goalRuns(worker), expected);
  for (const [i, m] of worker.entries()) {
    if (lane(m) !== 'goal') continue;
    const turn = turns.find(t => t.input.runId === meta(m).runId)!;
    assert.equal(meta(m).source, 'entry');
    assert.equal(meta(m).synthetic, true);
    assert.equal(worker[i - 1].text, turn.input.messages[0].text);
    assert.ok(m.text.includes(turn.goal));
  }
  const last = turns.at(-1)!;
  const briefing = worker.find(m => meta(m).source === 'delegation_briefing')!;
  assert.ok(briefing.text.includes(last.task));
  assert.ok(!briefing.text.includes(last.goal));

  const next = buildOrchestratorRunInput([new HumanMessage('继续')]);
  next.messages.unshift(...compactionHistory());
  const result = await graph.invoke(next, config);
  assert.equal(observe.inputs.length, 1);
  assert.equal(result.runUserRequest, last.goal);
  for (const input of act.inputs.slice(-2)) assert.deepEqual(goalRuns(input), [last.input.runId]);
  const resumed = subagent.inputs.at(-1)!;
  assert.deepEqual(goalRuns(resumed), expected);
  const receipts = resumed.filter(m => lane(m) === 'capability:north' && ToolMessage.isInstance(m));
  assert.deepEqual(receipts.map(m => meta(m).runId), [last.input.runId]);
} else {
  for (const arm of arms) {
    test(arm + ' scopes Entry and Worker history across correction and compacted continuation', () => {
      execFileSync(process.execPath, ['--import', 'tsx/esm', fileURLToPath(import.meta.url), '--probe', arm],
        { timeout: 60_000 });
    });
  }
}
