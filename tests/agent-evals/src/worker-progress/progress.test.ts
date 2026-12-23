import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { setAgentMessageDelegationScope, setAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { runAgent } from '../../../../packages/pet-agent/src/agent/runAgent';
import { call, dispatch, fixture, Script, type Effect } from '../queue-root-fixture';
import { projectProgress, workerProgress } from './progress';

const arm = process.env.PROGRESS_ARM ?? 'A';
const natural = 'Interim finding from the Worker.';
const recorded = 'Explicitly recorded by the Worker.';
const query = 'query_agent_messages';

function step() {
  const action = call('issue_west');
  action.content = natural;
  action.additional_kwargs.reasoning_content = 'private thoughts';
  return action;
}

function receipts(messages: BaseMessage[]) {
  return messages.filter(m => ToolMessage.isInstance(m) && m.name === 'delegate_capability').map(m => JSON.parse(m.text));
}

test('Root only shows current self-reports to the Supervisor and keeps the real tool lookup', async () => {
  const threadId = randomUUID();
  const ledger: Effect[] = [];
  const registry = fixture('progress', ledger);
  const goal = 'Issue a receipt and prepare the report.';
  const act = new Script([
    call('update_plan', { add: [{ capability: 'west', objective: goal }] }),
    dispatch('west'), call(query), dispatch('west'), new AIMessage('Reported.'),
  ]);
  const subagent = new Script([
    step(), ...(arm === 'D' ? [call('record_progress', { text: recorded })] : []),
    new AIMessage('Issued.'), new AIMessage('Prepared.'),
  ]);
  const answer = new Script([call('plan_request', { goal }), new AIMessage('Finished.')]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: { act, subagent, answer } });
  const invoke = (request: string) => runAgent(graph, { threadId, messages: [new HumanMessage(request)] }, { registry });
  const result = await invoke(goal);
  assert.equal(result.reply, 'Reported.');
  assert.equal(ledger.length, 1);
  const progress = arm === 'A' ? undefined : { source: 'worker_self_report', notes: [arm === 'D' ? recorded : natural] };
  for (const messages of act.inputs.slice(2, 4)) {
    assert.deepEqual(receipts(messages)[0].worker_progress, progress);
    assert.ok(!JSON.stringify(messages).includes('private thoughts'));
  }
  const lookup = act.inputs[3].find(m => ToolMessage.isInstance(m) && m.name === query);
  assert.ok(lookup?.text.includes(ledger[0].code!));
  assert.deepEqual(receipts(act.inputs[4]).map(result => result.worker_progress), [undefined, undefined]);
  const { values } = await graph.getState({ configurable: { thread_id: threadId, registry } });
  await invoke('Thanks.');
  for (const history of [result.messages, values.messages, answer.inputs, subagent.inputs]) {
    assert.ok(!JSON.stringify(history).includes('worker_progress'));
  }
});

test('Selection excludes hidden reasoning, final replies, synthetic budget notices and other delegations', () => {
  const scope = { lane: 'capability:west', runId: 'run', delegationId: 'worker' } as const;
  const action = step();
  action.content = [{ type: 'reasoning', reasoning: 'private' }, { type: 'text', text: natural }];
  const messages = [
    action, new AIMessage('Final reply.'), call('issue_west'),
    setAgentMessageMetadata(step(), { runtimeNotice: 'subagent_budget' }),
    new ToolMessage({ name: 'record_progress', content: 'Error', tool_call_id: 'error',
      artifact: { note: 'Failed note.' }, status: 'error' }),
  ].map(m => setAgentMessageDelegationScope(m, scope));
  messages.push(setAgentMessageDelegationScope(step(), { ...scope, delegationId: 'previous' }));
  assert.deepEqual(workerProgress(messages, scope, 'B'), [natural]);
  assert.deepEqual(workerProgress(messages, scope, 'C'), [natural]);
  assert.deepEqual(workerProgress(messages, scope, 'D'), []);
});

test('a rejected mixed batch is control feedback only', () => {
  const rejected = new ToolMessage({
    name: 'delegate_capability', tool_call_id: 'mixed', status: 'error', content: 'Batch rejected.',
  });
  const scope = { lane: 'capability:west', runId: 'run', delegationId: 'worker' } as const;
  const views = [{ scope, messages: [setAgentMessageDelegationScope(step(), scope)] }];
  assert.deepEqual(projectProgress([rejected], views, 'C'), [rejected]);
});
