import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { getAgentMessageLane as lane, getAgentMessageMetadata as meta, isEntryRoutingMessage,
  queryAgentMessages } from '../../../../../packages/pet-agent/src/agent/messages';
import { createOrchestratorGraph } from '../../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../../packages/pet-agent/src/agent/orchestrator/state';
import { Script, call, dispatch, fixture, compactionHistory } from '../../queue-root-fixture';
import { writingCases } from './cases';
import { replay, summarize, write } from './trial';

test('Entry and Worker history stay scoped across correction and compacted continuation', async () => {
  const turns = [1, 2, 3, 4].map(n => ({ goal: 'scope-' + n, task: 'task-' + n,
    input: buildOrchestratorRunInput([new HumanMessage('request-' + n)]) }));
  const answer = new Script([call('continue'), ...turns.map(t => call('plan_request', { goal: t.goal })), call('continue')]);
  const act = new Script([...turns.flatMap(t => [
    call('update_plan', { add: [{ capability: 'north', objective: t.task }] }), dispatch('north'), new AIMessage('reply'),
  ]), dispatch('north'), new AIMessage('reply')]);
  const note = 'Record the issued permit.';
  const subagent = new Script([...turns.slice(0, -1).map(() => new AIMessage('done')),
    new AIMessage({ content: note, tool_calls: call('issue_north').tool_calls }),
    new AIMessage('done'), new AIMessage('resumed')]);
  const observe = new Script([new AIMessage('summary')]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: { answer, act, subagent, observe },
    contextWindowTokens: 12_000, subagentContextWindowTokens: 128_000 });
  const config = { configurable: { thread_id: 'views', registry: fixture('views', []) } };
  for (const { input } of turns) await graph.invoke(input, config);

  const retry = answer.inputs[1].filter(isEntryRoutingMessage);
  assert.deepEqual(retry.map(m => meta(m).runId), [turns[0].input.runId, turns[0].input.runId]);
  assert.ok(AIMessage.isInstance(retry[0]) && ToolMessage.isInstance(retry[1]));
  assert.equal(retry[0].tool_calls?.[0].id, retry[1].tool_call_id);
  const entry = answer.inputs.at(-1)!;
  assert.ok(!entry.some(isEntryRoutingMessage));
  const snapshot = entry.find(m => m.text.includes(turns[2].task));
  assert.ok(snapshot);
  assert.ok(!snapshot.text.includes(turns[2].goal));

  const goalRuns = (messages: BaseMessage[]) => messages.filter(m => lane(m) === 'goal').map(m => meta(m).runId);
  const expected = turns.map(t => t.input.runId);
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
  assert.deepEqual(queryAgentMessages(result.messages).goals('latest').select().messages.map(m => m.text), [last.goal]);
  for (const input of act.inputs.slice(-2)) assert.deepEqual(goalRuns(input), []);
  const resumed = subagent.inputs.at(-1)!;
  assert.deepEqual(goalRuns(resumed), expected);
  const issued = worker.find(m => ToolMessage.isInstance(m) && m.name === 'issue_north');
  assert.ok(issued && ToolMessage.isInstance(issued) && meta(issued).runId === last.input.runId);
  assert.ok(!resumed.some(m => lane(m) === 'capability:north' || lane(m) === 'evidence'));
  const nextBriefing = resumed.at(-1)!;
  assert.equal(meta(nextBriefing).source, 'delegation_briefing');
  for (const marker of [note, issued.tool_call_id, issued.text]) assert.ok(nextBriefing.text.includes(marker));
});

test('writing and fixed replay preserve the saved body and show each goal once after compaction', async () => {
  const spec = writingCases.withdraw;
  const summary = await summarize(spec, new Script([new AIMessage('Earlier exchanges')]));
  const file = { filename: 'draft.md', body: 'Revised manuscript' };
  const worker = () => new Script([call('save_document', file), new AIMessage(file.filename)]);
  const continued = await write(spec, {
    answer: new Script([call('continue')]), act: new Script([dispatch('manuscript'), new AIMessage(file.filename)]),
    subagent: worker(),
  }, summary);
  const fixed = await replay('withdraw', worker(), summary);
  assert.equal(continued.explicit, null);
  assert.ok(fixed.explicit);
  assert.notEqual(continued.summaryHash, fixed.summaryHash);
  for (const row of [continued, fixed]) {
    assert.ok(row.finished && row.summaryHash);
    assert.deepEqual(row.files, [file]);
    assert.deepEqual(new Set(row.views.map(v => v.stage)), new Set(['entry', 'supervisor', 'worker']));
    const goals = row === fixed ? [1, 2, 3, 4, 5] : [1, 2, 3, 4];
    for (const view of row.views) {
      assert.deepEqual(view.goals, view.stage === 'worker' ? goals : view.stage === 'supervisor' && row.explicit ? [5] : []);
      assert.ok(!view.snapshot && !view.routes && !view.repeated);
    }
  }
});
