import assert from 'node:assert/strict';
import test from 'node:test';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import {
  MAX_OBJECTIVE_CHARS, capabilityExecutionSnapshotSchema, delegateCapabilitySchema,
  submitWorkSchema,
} from './protocol';
import { reviewCurrentSchema } from './tools/reviewCurrentTool';

test('control schemas describe plan, review, adjustment and explicit execution without persisted dispatch state', () => {
  const tasks = [{ capability: 'general', objective: 'Verify the change' }];
  for (const control of [
    { schema: submitWorkSchema, args: { source: 'plan', tasks } },
    { schema: delegateCapabilitySchema, args: { ...tasks[0], briefing: 'Execute current objective.' } },
    { schema: reviewCurrentSchema, args: { completed: false, reason: 'Missing verification' } },
    { schema: reviewCurrentSchema, args: { completed: true, reason: 'Verified' } },
    { schema: submitWorkSchema, args: { source: 'plan', tasks, revision: {
      adjustedGoal: 'Calibrated goal', reason: 'New request', currentTask: 'replace',
    } } },
  ]) assert.deepEqual(control.schema.parse(control.args), control.args);
});

test('control schemas reject unknown fields, empty tasks and invalid review values', () => {
  const item = { capability: 'general', objective: 'Verify the change' };
  for (const control of [
    { schema: submitWorkSchema, args: { source: 'plan', tasks: [] } },
    { schema: submitWorkSchema, args: { source: 'plan', tasks: [{ capability: 'general', objective: 'x'.repeat(MAX_OBJECTIVE_CHARS + 1) }] } },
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
    task: 'Verify the change', briefing: '  Verify the change.\n  Preserve evidence.  ' };
  assert.deepEqual(capabilityExecutionSnapshotSchema.parse(snapshot), snapshot);
  assert.equal(capabilityExecutionSnapshotSchema.safeParse({ ...snapshot, briefing: undefined }).success, false);
  assert.equal(capabilityExecutionSnapshotSchema.safeParse({ ...snapshot, briefing: ' \n ' }).success, false);
  assert.equal(capabilityExecutionSnapshotSchema.safeParse({ ...snapshot, workItemId: undefined }).success, false);
});

test('plan objectives and delegation briefings have distinct schemas', () => {
  const tasks = [{ capability: 'general', objective: 'Verify the change' }];
  const plan = { source: 'plan', tasks };
  assert.deepEqual(submitWorkSchema.parse(plan), plan);
  assert.equal(submitWorkSchema.safeParse({ ...plan, tasks: [{ ...tasks[0], briefing: 'Premature detail' }] }).success, false);
  const args = { ...tasks[0], briefing: '  # Current work\nUse prior evidence.  ' };
  assert.deepEqual(delegateCapabilitySchema.parse(args), args);
  assert.equal(delegateCapabilitySchema.safeParse({ ...args, planItemId: 'model-supplied' }).success, false);
});

test('submit_work validates its source and delegate_capability takes only the three work fields', () => {
  const briefing = '  # Current work\nPreserve the original evidence.  ';
  const item = { capability: 'general', objective: 'Verify the change' };
  const work = { ...item, briefing };
  const plan = { source: 'plan', tasks: [item] };
  const independent = { source: 'independent', ...work };
  assert.deepEqual(submitWorkSchema.parse(independent), independent);
  assert.deepEqual(delegateCapabilitySchema.parse(work), work);
  for (const args of [work, { tasks: [item] }, { ...plan, source: 'once' },
    { ...plan, id: 'external' }, { ...independent, workItemId: 'external' }]) {
    assert.equal(submitWorkSchema.safeParse(args).success, false);
  }
  for (const args of [{}, { briefing }, { ...work, briefing: ' \n ' }, { ...work, id: 'external' }, { items: [work] }]) {
    assert.equal(delegateCapabilitySchema.safeParse(args).success, false);
    assert.equal(submitWorkSchema.safeParse({ source: 'independent', ...args }).success, false);
  }
  assert.equal(delegateCapabilitySchema.safeParse(independent).success, false);
  assert.equal(delegateCapabilitySchema.safeParse(plan).success, false);
});

test('submit_work forwards only the fields for the selected source', () => {
  const task = { capability: 'general', objective: 'Verify the change' };
  const work = { capability: 'other', objective: 'Write the report', briefing: '  Use the verified evidence.  ' };
  const input = { tasks: [{ capability: ' general ', objective: task.objective }],
    ...work, objective: ' Write the report ' };
  assert.deepEqual(submitWorkSchema.parse({ source: 'plan', ...input }), { source: 'plan', tasks: [task] });
  assert.deepEqual(submitWorkSchema.parse({ source: 'independent', ...input }), { source: 'independent', ...work });
});

test('submit_work requires the fields for the chosen source', () => {
  const task = { capability: 'general', objective: 'Verify the change' };
  for (const args of [
    { source: 'plan', ...task, briefing: 'Verify.' },
    { source: 'independent', tasks: [task] },
    { source: 'independent', ...task },
  ]) assert.equal(submitWorkSchema.safeParse(args).success, false);
});

test('submit_work accepts revisions only for a plan and rejects invalid revisions', () => {
  const item = { capability: 'general', objective: 'Verify the change' };
  const plan = { source: 'plan', tasks: [item] };
  const revision = { reason: 'Use the returned evidence.', currentTask: 'keep' };
  assert.deepEqual(submitWorkSchema.parse({ ...plan, revision }), { ...plan, revision });
  for (const args of [
    { source: 'independent', ...item, briefing: 'Verify.', revision },
    { source: 'plan', revision },
    { ...plan, revision: null },
    { ...plan, revision: {} },
    { ...plan, revision: { ...revision, currentTask: 'append' } },
    { ...plan, revision: { ...revision, reason: ' ' } },
    { ...plan, revision: { ...revision, adjustedGoal: ' ' } },
    { ...plan, revision: { ...revision, id: 'model-chosen' } },
    { ...plan, revision: { ...revision, version: 1 } },
    { ...plan, revision, version: 1 },
  ]) assert.equal(submitWorkSchema.safeParse(args).success, false);
});

test('the model receives an object schema with a required source for submit_work', () => {
  const parameters = convertToOpenAITool({
    name: 'submit_work', description: 'Submit work.', schema: submitWorkSchema,
  }).function.parameters;
  assert.ok(parameters && 'required' in parameters && 'properties' in parameters);
  assert.deepEqual(parameters.required, ['source']);
  assert.deepEqual(Object.keys(parameters.properties ?? {}).sort(), ['briefing', 'capability', 'objective', 'revision', 'source', 'tasks']);
  assert.partialDeepStrictEqual(parameters, {
    type: 'object', additionalProperties: false,
    properties: {
      source: { enum: ['plan', 'independent'] },
      tasks: { type: 'array', minItems: 1, maxItems: 24, items: {
        type: 'object', required: ['capability', 'objective'], additionalProperties: false,
        properties: { capability: { type: 'string', maxLength: 200 }, objective: { type: 'string', maxLength: MAX_OBJECTIVE_CHARS } },
      } },
      revision: { type: 'object', required: ['reason', 'currentTask'], additionalProperties: false,
        properties: {
          reason: { type: 'string' }, currentTask: { enum: ['keep', 'replace'] }, adjustedGoal: { type: 'string' },
        },
      },
      capability: { type: 'string' }, objective: { type: 'string' }, briefing: { type: 'string' },
    },
  });
});
