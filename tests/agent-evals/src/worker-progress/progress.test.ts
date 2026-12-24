import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import {
  EVIDENCE_LANE, getAgentMessageLane, setAgentMessageDelegationScope, setAgentMessageMetadata,
} from '../../../../packages/pet-agent/src/agent/messages';
import { workerProgress } from '../../../../packages/pet-agent/src/agent/orchestrator/messageViews/workerProgress';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { runAgent } from '../../../../packages/pet-agent/src/agent/runAgent';
import { call, dispatch, fixture, Script, type Effect } from '../queue-root-fixture';

const natural = 'Interim finding from the Worker.';
const query = 'query_agent_messages';
const evidence = (m: BaseMessage) => getAgentMessageLane(m) === EVIDENCE_LANE;

function step() {
  const action = call('issue_west');
  action.content = natural;
  action.additional_kwargs.reasoning_content = 'private thoughts';
  return action;
}

test('Supervisor sees progress on demand and the public reply excludes the evidence lane', async () => {
  const threadId = randomUUID();
  const ledger: Effect[] = [];
  const registry = fixture('progress', ledger);
  const goal = 'Issue a receipt and prepare the report.';
  const act = new Script([
    call('update_plan', { add: [{ capability: 'west', objective: goal }] }),
    dispatch('west'), call(query), dispatch('west'), new AIMessage('Reported.'),
  ]);
  const subagent = new Script([step(), new AIMessage('Issued.'), new AIMessage('Prepared.')]);
  const answer = new Script([call('plan_request', { goal }), new AIMessage('Finished.')]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: { act, subagent, answer } });
  const invoke = (request: string) => runAgent(graph, { threadId, messages: [new HumanMessage(request)] }, { registry });
  const result = await invoke(goal);
  assert.equal(result.reply, 'Reported.');
  assert.equal(ledger.length, 1);
  assert.ok(!act.inputs[2].some(m => m.text.includes(natural)));
  const lookup = act.inputs[3].find(m => ToolMessage.isInstance(m) && m.name === query);
  assert.ok(lookup && lookup.text.includes(ledger[0].code!));
  const { values } = await graph.getState({ configurable: { thread_id: threadId, registry } });
  const records: BaseMessage[] = values.messages.filter(evidence);
  assert.equal(records.length, 1);
  const record = JSON.parse(records[0].text);
  assert.equal(record.scope.delegationId, ledger[0].delegationId);
  assert.equal(record.worker_progress[0].message.content, natural);
  assert.deepEqual(JSON.parse(lookup.text).tool_records, [{ ...record, period: 'current' }]);
  assert.ok(!JSON.stringify([records, act.inputs]).includes('private thoughts'));
  await invoke('Thanks.');
  assert.ok(![...result.messages, ...answer.inputs.flat(), ...subagent.inputs.flat(), ...act.inputs.flat()].some(evidence));
  assert.ok(!JSON.stringify([answer.inputs, subagent.inputs]).includes('worker_progress'));
});

test('Only complete, non-synthetic batches with visible text in this delegation are published', () => {
  const scope = { lane: 'capability:west', runId: 'run', delegationId: 'worker' } as const;
  const action = step();
  action.content = [{ type: 'reasoning', reasoning: 'private' }, { type: 'text', text: natural }];
  const pair = (request: AIMessage, metadata = {}) => [setAgentMessageMetadata(request, metadata), new ToolMessage({
    name: 'issue_west', content: 'Issued.', tool_call_id: request.tool_calls![0].id!, artifact: { internal: true },
  })];
  const messages = [
    ...pair(action), new AIMessage('Final reply.'), ...pair(call('issue_west')),
    ...pair(step(), { runtimeNotice: 'subagent_budget' }),
    ...pair(step(), { synthetic: true }), step(),
  ].map(m => setAgentMessageDelegationScope(m, scope));
  messages.push(...pair(step()).map(m => setAgentMessageDelegationScope(m, { ...scope, delegationId: 'previous' })));
  const notes = workerProgress(messages, scope);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].message.content, natural);
  assert.equal(notes[0].results[0].tool_call_id, action.tool_calls![0].id);
  assert.ok(!JSON.stringify(notes).includes('private'));
  assert.ok(!JSON.stringify(notes).includes('internal'));
});

test('A rejected mixed batch cannot publish progress', async () => {
  const ledger: Effect[] = [];
  const goal = 'Issue a west receipt.';
  const act = new Script([
    call('update_plan', { add: [{ capability: 'west', objective: goal }] }),
    ids => new AIMessage({ content: '', tool_calls: [
      ...dispatch('west')(ids).tool_calls!, ...call('update_plan', { remove: [ids.west] }).tool_calls!,
    ] }),
    new AIMessage('Stopped.'),
  ]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: {
    act, answer: new Script([call('plan_request', { goal })]), subagent: new Script([]),
  } });
  const threadId = randomUUID();
  const registry = fixture('mixed', ledger);
  await runAgent(graph, { threadId, messages: [new HumanMessage(goal)] }, { registry });
  const { values } = await graph.getState({ configurable: { thread_id: threadId, registry } });
  assert.ok(act.inputs.at(-1)!.some(m => ToolMessage.isInstance(m)
    && m.name === 'delegate_capability' && m.status === 'error'));
  assert.equal(ledger.length, 0);
  assert.ok(!values.messages.some(evidence));
});
