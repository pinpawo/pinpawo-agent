import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_OBJECTIVE_CHARS, capabilityExecutionSnapshotSchema, delegateCapabilitySchema,
  submitWorkSchema,
} from '../../../../src/agent/orchestrator/runSupervisor/protocol';
import { submitPlanSchema } from '../../../../src/agent/orchestrator/runSupervisor/tools/submitPlanTool';
import { adjustPlanSchema } from '../../../../src/agent/orchestrator/runSupervisor/tools/adjustPlanTool';
import { reviewCurrentSchema } from '../../../../src/agent/orchestrator/runSupervisor/tools/reviewCurrentTool';

test('control schemas describe plan, review, adjustment and explicit execution without persisted dispatch state', () => {
  const tasks = [{ capability: 'general', objective: 'Verify the change' }];
  for (const control of [
    { schema: submitPlanSchema, args: { tasks } },
    { schema: delegateCapabilitySchema, args: { ...tasks[0], briefing: 'Execute current objective.' } },
    { schema: reviewCurrentSchema, args: { completed: false, reason: 'Missing verification' } },
    { schema: reviewCurrentSchema, args: { completed: true, reason: 'Verified' } },
    { schema: adjustPlanSchema, args: { adjustedGoal: 'Calibrated goal', reason: 'New request', currentTask: 'replace', tasks } },
  ]) assert.deepEqual(control.schema.parse(control.args), control.args);
});

test('control schemas reject unknown fields, empty tasks and invalid review values', () => {
  const item = { capability: 'general', objective: 'Verify the change' };
  for (const control of [
    { schema: submitPlanSchema, args: { tasks: [] } },
    { schema: submitPlanSchema, args: { tasks: [{ capability: 'general', objective: 'x'.repeat(MAX_OBJECTIVE_CHARS + 1) }] } },
    { schema: reviewCurrentSchema, args: { reason: ' ' } },
    { schema: reviewCurrentSchema, args: { reason: 'Review', completed: 'false' } },
    { schema: reviewCurrentSchema, args: { reason: 'Review', reply: ' ' } },
    { schema: reviewCurrentSchema, args: { reason: 'Review', pendingCall: {} } },
    { schema: reviewCurrentSchema, args: { completed: true, reason: 'Verified', reply: 'Done' } },
    { schema: delegateCapabilitySchema, args: { ...item, briefing: 'Task', priorDelegationIds: ['not-a-model-parameter'] } },
    { schema: delegateCapabilitySchema, args: { ...item, briefing: null } },
    { schema: delegateCapabilitySchema, args: { ...item, briefing: 'Execute', guidance: 'Old field' } },
    { schema: delegateCapabilitySchema, args: { planItemId: 'model-selected-task' } },
    { schema: delegateCapabilitySchema, args: { ...item, briefing: ' ' } },
    { schema: delegateCapabilitySchema, args: { control: {}, execution: {} } },
    { schema: delegateCapabilitySchema, args: { ...item, briefing: 'Verify.', selection: { source: 'plan', index: 1 } } },
  ]) assert.equal(control.schema.safeParse(control.args).success, false);
});

test('execution snapshot is internal and does not duplicate model arguments', () => {
  const snapshot = { workItemId: 'task', delegationId: 'delegation', capability: 'general',
    task: 'Verify the change', briefing: 'Verify the change' };
  assert.deepEqual(capabilityExecutionSnapshotSchema.parse(snapshot), snapshot);
  assert.equal(capabilityExecutionSnapshotSchema.safeParse({ ...snapshot, briefing: undefined }).success, false);
  assert.equal(capabilityExecutionSnapshotSchema.safeParse({ ...snapshot, workItemId: undefined }).success, false);
});

test('plan objectives and delegation briefings have distinct schemas', () => {
  const tasks = [{ capability: 'general', objective: 'Verify the change' }];
  assert.deepEqual(submitPlanSchema.parse({ tasks }).tasks, tasks);
  assert.equal(submitPlanSchema.safeParse({ tasks: [{ ...tasks[0], briefing: 'Premature detail' }] }).success, false);
  const args = { ...tasks[0], briefing: '  # Current work\nUse prior evidence.  ' };
  assert.deepEqual(delegateCapabilitySchema.parse(args), args);
  assert.equal(delegateCapabilitySchema.safeParse({ ...args, planItemId: 'model-supplied' }).success, false);
});

test('submission and delegation both require one complete work item and its briefing', () => {
  const briefing = '  # Current work\nPreserve the original evidence.  ';
  const work = { capability: 'general', objective: 'Verify the change', briefing };
  for (const schema of [submitWorkSchema, delegateCapabilitySchema]) {
    assert.deepEqual(schema.parse(work), work);
    for (const args of [{}, { briefing }, { ...work, briefing: ' \n ' }, { ...work, id: 'external' }, { items: [work] }]) {
      assert.equal(schema.safeParse(args).success, false);
    }
  }
});
