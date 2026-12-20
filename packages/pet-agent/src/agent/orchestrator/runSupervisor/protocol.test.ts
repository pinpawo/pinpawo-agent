import assert from 'node:assert/strict';
import test from 'node:test';
import { delegateCapabilitySchema, pendingDelegationSchema, isSupervisorControlTool } from './protocol';
import { workQueueChangeSchema } from '../../workQueue/queue';

test('a native dispatch names a queue item and cannot substitute its execution data', () => {
  const args = { item: 'q-2', briefing: '  Preserve every line.\n' };
  assert.deepEqual(delegateCapabilitySchema.parse(args), args);
  for (const other of [{}, { item: '' }, { ...args, objective: 'replace' }, { ...args, capability: 'shell' }]) {
    assert.equal(delegateCapabilitySchema.safeParse(other).success, false);
  }
  const pending = { toolCallId: 'call', runId: 'run', goal: 'Deliver',
    item: { id: args.item, capability: 'general', objective: 'Write a report.' }, briefing: args.briefing };
  assert.deepEqual(pendingDelegationSchema.parse(pending), pending);
  assert.equal(pendingDelegationSchema.safeParse({ ...pending, origin: { source: 'independent' } }).success, false);
});

test('only queue edits and delegation change state and both reject extra selection fields', () => {
  assert.equal(isSupervisorControlTool('list_work'), false);
  assert.equal(isSupervisorControlTool('capability_details'), false);
  assert.equal(isSupervisorControlTool('delegate_capability'), true);
  assert.equal(isSupervisorControlTool('update_plan'), true);
  const item = { capability: 'general', objective: 'Do it.' };
  assert.deepEqual(workQueueChangeSchema.parse({ add: [item] }), { add: [item] });
  for (const change of [
    { add: [{ ...item, briefing: 'do it' }] }, { add: [{ ...item, objective: '   ' }] },
    { complete: [{ id: 'q-1', messageId: 'a' }] }, { update: [{ id: 'q-2', status: 'completed' }] },
  ]) assert.equal(workQueueChangeSchema.safeParse(change).success, false);
});
