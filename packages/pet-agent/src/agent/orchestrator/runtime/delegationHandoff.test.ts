import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata } from '../../messages';
import { readDelegationHandoff } from './delegationHandoff';

const scope = { runId: 'run', taskId: 'task' };
const toolCallId = 'delegate-once';
const args = { item: { id: 'independent-item', capability: 'general', objective: 'Check status.' }, briefing: 'Return the status.' };
const work = { ...args, goal: 'Verify the current status.', origin: { source: 'independent' } };

function request(args: Record<string, unknown>) {
  return setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
    id: toolCallId, name: 'delegate_capability', args,
  }] }), { ...scope, source: 'supervisor' });
}

test('a private handoff is valid only for the current native request, run and task', () => {
  const state = { ...scope, messages: [request({})] };
  const handoff = { ...scope, toolCallId, ...work };
  assert.deepEqual(readDelegationHandoff({ ...state, runPendingDelegation: handoff }, toolCallId), work);
  for (const runPendingDelegation of [null, { ...handoff, runId: 'earlier-run' }, { ...handoff, taskId: 'other-task' },
    { ...handoff, toolCallId: 'another-call' }, { ...handoff, briefing: undefined }]) {
    assert.equal(readDelegationHandoff({ ...state, runPendingDelegation }, toolCallId), null);
  }
  assert.equal(readDelegationHandoff({ ...state, runPendingDelegation: handoff }, 'another-call'), null);
  assert.equal(readDelegationHandoff({ ...state, messages: [request(args)], runPendingDelegation: handoff }, toolCallId), null);
});

test('a prior two-field native request requires its matching partial handoff', () => {
  const state = { ...scope, messages: [request(args)] };
  const partial = { ...scope, toolCallId, goal: work.goal, origin: work.origin };
  assert.deepEqual(readDelegationHandoff({ ...state, runPendingDelegation: partial }, toolCallId), work);
  assert.equal(readDelegationHandoff(state, toolCallId), null);
  assert.equal(readDelegationHandoff({ ...state, messages: [request({})], runPendingDelegation: partial }, toolCallId), null);
});

test('only a previously accepted full native request can supply a legacy handoff', () => {
  const message = request(work);
  assert.deepEqual(readDelegationHandoff({ ...scope, messages: [message] }, toolCallId), work);
  assert.equal(readDelegationHandoff({ ...scope, messages: [message], runPendingDelegation: {} }, toolCallId), null);
  assert.equal(readDelegationHandoff({ ...scope, runId: 'other-run', messages: [message] }, toolCallId), null);
  const privateAttempt = setAgentMessageMetadata(new AIMessage(message), { ...scope, lane: 'supervisor' });
  assert.equal(readDelegationHandoff({ ...scope, messages: [privateAttempt] }, toolCallId), null);
});
