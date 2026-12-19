import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata } from '../../messages';
import { readDelegationHandoff } from './delegationHandoff';

const scope = { runId: 'run' };
const toolCallId = 'delegate-once';
const args = { item: { id: 'queue-1', capability: 'general', objective: 'Check status.' }, briefing: 'Return the status.' };
const work = { ...args, goal: 'Verify the current status.' };

function request(args: Record<string, unknown>) {
  return setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
    id: toolCallId, name: 'delegate_capability', args,
  }] }), { ...scope, source: 'supervisor' });
}

test('a private handoff is valid only for the current native request and run', () => {
  const state = { ...scope, messages: [request({ item: work.item.id, briefing: work.briefing })] };
  const handoff = { ...scope, toolCallId, ...work };
  assert.deepEqual(readDelegationHandoff({ ...state, runPendingDelegation: handoff }, toolCallId), work);
  for (const runPendingDelegation of [null, { ...handoff, runId: 'earlier-run' },
    { ...handoff, toolCallId: 'another-call' }, { ...handoff, briefing: undefined }]) {
    assert.equal(readDelegationHandoff({ ...state, runPendingDelegation }, toolCallId), null);
  }
  assert.equal(readDelegationHandoff({ ...state, runPendingDelegation: handoff }, 'another-call'), null);
  assert.equal(readDelegationHandoff({ ...state, messages: [request(args)], runPendingDelegation: handoff }, toolCallId), null);
  const privateAttempt = setAgentMessageMetadata(request({ item: work.item.id, briefing: work.briefing }), { ...scope, lane: 'supervisor' });
  assert.equal(readDelegationHandoff({ ...state, messages: [privateAttempt], runPendingDelegation: handoff }, toolCallId), null);
});

test('work is resolved only from a complete handoff in Root state', () => {
  const partial = { ...scope, toolCallId, goal: work.goal };
  assert.equal(readDelegationHandoff({ ...scope, messages: [request({ item: work.item.id, briefing: work.briefing })], runPendingDelegation: partial }, toolCallId), null);
  assert.equal(readDelegationHandoff({ ...scope, messages: [request(work)] }, toolCallId), null);
  for (const call of [{ item: 'queue-2', briefing: work.briefing }, { item: work.item.id, briefing: 'Different briefing.' },
    { briefing: work.briefing }]) {
    assert.equal(readDelegationHandoff({ ...scope, messages: [request(call)],
      runPendingDelegation: { ...scope, toolCallId, ...work } }, toolCallId), null);
  }
});
