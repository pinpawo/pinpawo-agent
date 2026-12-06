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
  const state = { ...scope, messages: [request({ briefing: work.briefing })] };
  const handoff = { ...scope, toolCallId, ...work };
  assert.deepEqual(readDelegationHandoff({ ...state, runPendingDelegation: handoff }, toolCallId), work);
  for (const runPendingDelegation of [null, { ...handoff, runId: 'earlier-run' }, { ...handoff, taskId: 'other-task' },
    { ...handoff, toolCallId: 'another-call' }, { ...handoff, briefing: undefined }]) {
    assert.equal(readDelegationHandoff({ ...state, runPendingDelegation }, toolCallId), null);
  }
  assert.equal(readDelegationHandoff({ ...state, runPendingDelegation: handoff }, 'another-call'), null);
  assert.equal(readDelegationHandoff({ ...state, messages: [request(args)], runPendingDelegation: handoff }, toolCallId), null);
  const privateAttempt = setAgentMessageMetadata(request({}), { ...scope, lane: 'supervisor' });
  assert.equal(readDelegationHandoff({ ...state, messages: [privateAttempt], runPendingDelegation: handoff }, toolCallId), null);
});

test('work is resolved only from a complete handoff in Root state', () => {
  const partial = { ...scope, toolCallId, goal: work.goal, origin: work.origin };
  assert.equal(readDelegationHandoff({ ...scope, messages: [request(args)], runPendingDelegation: partial }, toolCallId), null);
  assert.equal(readDelegationHandoff({ ...scope, messages: [request(work)] }, toolCallId), null);
  assert.deepEqual(readDelegationHandoff({
    ...scope, messages: [request({ briefing: 'A different message briefing.' })],
    runPendingDelegation: { ...scope, toolCallId, ...work },
  }, toolCallId), work);
});
