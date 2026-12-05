import assert from 'node:assert/strict';
import test from 'node:test';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { FakeToolCallingModel } from 'langchain';
import {
  MAX_OBJECTIVE_CHARS, adjustPlanSchema, capabilityExecutionSnapshotSchema, delegateCapabilitySchema, selectedWorkSchema,
  submitWorkSchema,
} from './protocol';
import { createExecuteSelectedWorkTool } from '../runtime/executeSelectedWorkTool';
import { createDelegateCapabilityTool } from './tools/delegateCapabilityTool';
import { reviewCurrentSchema } from './tools/reviewCurrentTool';

const task = { capability: 'general', objective: 'Verify the change' };
const selected = { item: { id: 'confirmed-item', ...task }, goal: 'Verify the change',
  briefing: '  # Current work\nUse prior evidence.  ', origin: { source: 'plan' } };
const delegation = { item: selected.item, briefing: selected.briefing };

test('control schemas describe plan, review, adjustment and explicit delegation', () => {
  const tasks = [task];
  for (const control of [
    { schema: submitWorkSchema, args: { source: 'plan', tasks } },
    { schema: delegateCapabilitySchema, args: delegation },
    { schema: reviewCurrentSchema, args: { completed: false, reason: 'Missing verification' } },
    { schema: reviewCurrentSchema, args: { completed: true, reason: 'Verified' } },
    { schema: adjustPlanSchema, args: {
      tasks, adjustedGoal: 'Calibrated goal', reason: 'New request', currentTask: 'replace',
    } },
  ]) assert.deepEqual(control.schema.parse(control.args), control.args);
});

test('control schemas reject unknown fields, empty tasks and invalid review values', () => {
  for (const control of [
    { schema: submitWorkSchema, args: { source: 'plan', tasks: [] } },
    { schema: submitWorkSchema, args: { source: 'plan', tasks: [{ capability: 'general', objective: 'x'.repeat(MAX_OBJECTIVE_CHARS + 1) }] } },
    { schema: reviewCurrentSchema, args: { reason: ' ' } },
    { schema: reviewCurrentSchema, args: { reason: 'Review', completed: 'false' } },
    { schema: reviewCurrentSchema, args: { reason: 'Review', reply: ' ' } },
    { schema: reviewCurrentSchema, args: { reason: 'Review', pendingCall: {} } },
    { schema: reviewCurrentSchema, args: { completed: true, reason: 'Verified', reply: 'Done' } },
    { schema: delegateCapabilitySchema, args: { ...delegation, priorDelegationIds: ['external-id'] } },
    { schema: delegateCapabilitySchema, args: { ...delegation, briefing: null } },
    { schema: delegateCapabilitySchema, args: { ...delegation, briefing: ' ' } },
    { schema: delegateCapabilitySchema, args: { ...delegation, goal: selected.goal } },
    { schema: delegateCapabilitySchema, args: { ...delegation, origin: selected.origin } },
    { schema: selectedWorkSchema, args: { ...selected, goal: undefined } },
    { schema: delegateCapabilitySchema, args: { ...delegation, item: task } },
    { schema: selectedWorkSchema, args: { ...selected, origin: { ...selected.origin, index: 1 } } },
    { schema: delegateCapabilitySchema, args: { ...task, briefing: selected.briefing } },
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
  const tasks = [task];
  const plan = { source: 'plan', tasks };
  assert.deepEqual(submitWorkSchema.parse(plan), plan);
  assert.equal(submitWorkSchema.safeParse({ ...plan, tasks: [{ ...tasks[0], briefing: 'Premature detail' }] }).success, false);
  assert.deepEqual(selectedWorkSchema.parse(selected), selected);
  const independent = { ...selected, origin: { source: 'independent' } };
  assert.deepEqual(selectedWorkSchema.parse(independent), independent);
});

test('submit_work requires its source and validates flat independent work', () => {
  const briefing = '  # Current work\nPreserve the original evidence.  ';
  const work = { ...task, briefing };
  const plan = { source: 'plan', tasks: [task] };
  const independent = { source: 'independent', ...work };
  assert.deepEqual(submitWorkSchema.parse(independent), independent);
  for (const args of [work, { tasks: [task] }, { ...plan, source: 'once' },
    { ...plan, id: 'external' }, { ...independent, workItemId: 'external' }]) {
    assert.equal(submitWorkSchema.safeParse(args).success, false);
  }
  for (const args of [{}, { briefing }, { ...work, briefing: ' \n ' }, { ...work, id: 'external' }, { items: [work] }]) {
    assert.equal(submitWorkSchema.safeParse({ source: 'independent', ...args }).success, false);
  }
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

test('adjust_plan accepts a flat adjustment while both submission sources reject revision', () => {
  const tasks = [task];
  const revision = { reason: 'Use the returned evidence.', currentTask: 'keep' };
  assert.deepEqual(adjustPlanSchema.parse({ tasks, ...revision }), { tasks, ...revision });
  for (const args of [
    { source: 'plan', tasks, revision },
    { source: 'independent', ...task, briefing: 'Verify.', revision },
  ]) assert.equal(submitWorkSchema.safeParse(args).success, false);
  for (const args of [
    { tasks, revision }, { ...revision }, { tasks, ...revision, source: 'plan' },
    { tasks: [], ...revision }, { tasks, ...revision, currentTask: 'append' },
    { tasks, ...revision, reason: ' ' }, { tasks, ...revision, adjustedGoal: ' ' },
    { tasks, ...revision, id: 'model-chosen' }, { tasks, ...revision, version: 1 },
  ]) assert.equal(adjustPlanSchema.safeParse(args).success, false);
});

test('the model receives separate object schemas for submission and adjustment', () => {
  const parameters = convertToOpenAITool({
    name: 'submit_work', description: 'Submit work.', schema: submitWorkSchema,
  }).function.parameters;
  assert.ok(parameters && 'required' in parameters && 'properties' in parameters);
  assert.deepEqual(parameters.required, ['source']);
  assert.deepEqual(Object.keys(parameters.properties ?? {}).sort(), ['briefing', 'capability', 'objective', 'source', 'tasks']);
  assert.partialDeepStrictEqual(parameters, {
    type: 'object', additionalProperties: false,
    properties: {
      source: { enum: ['plan', 'independent'] },
      tasks: { type: 'array', minItems: 1, maxItems: 24, items: {
        type: 'object', required: ['capability', 'objective'], additionalProperties: false,
        properties: { capability: { type: 'string', maxLength: 200 }, objective: { type: 'string', maxLength: MAX_OBJECTIVE_CHARS } },
      } },
      capability: { type: 'string' }, objective: { type: 'string' }, briefing: { type: 'string' },
    },
  });
  const adjustment = convertToOpenAITool({ name: 'adjust_plan', description: 'Revise the plan.', schema: adjustPlanSchema }).function.parameters;
  assert.ok(adjustment && 'required' in adjustment && Array.isArray(adjustment.required) && 'properties' in adjustment);
  assert.deepEqual([...adjustment.required].sort(), ['currentTask', 'reason', 'tasks']);
  assert.deepEqual(Object.keys(adjustment.properties ?? {}).sort(), ['adjustedGoal', 'currentTask', 'reason', 'tasks']);
});

test('Supervisor takes the confirmed item and briefing and Root can resume a legacy invocation', () => {
  const supervisor = convertToOpenAITool(createDelegateCapabilityTool({
    work: 'plan', mode: 'entry', inputId: 'input', runId: 'run', taskId: 'task', userRequest: 'Verify the change',
    state: { runId: null, goal: null, plan: [] }, messages: [],
    catalog: { registryDigest: 'digest', entries: [], capabilityNames: [] },
    capabilityDisclosure: { registryDigest: 'digest', disclosedCapabilityNames: [] },
  }, 0)).function;
  const root = createExecuteSelectedWorkTool({ models: { act: new FakeToolCallingModel({ toolCalls: [] }) } });
  assert.equal(supervisor.name, 'delegate_capability');
  assert.equal(root.name, supervisor.name);
  assert.deepEqual(root.schema.parse(delegation), delegation);
  assert.deepEqual(root.schema.parse(selected), selected);
  assert.equal(delegateCapabilitySchema.safeParse(selected).success, false);
  const parameters = supervisor.parameters;
  assert.ok(parameters && 'required' in parameters && 'properties' in parameters);
  assert.deepEqual(parameters.required, ['item', 'briefing']);
  assert.deepEqual(Object.keys(parameters.properties ?? {}).sort(), ['briefing', 'item']);
  assert.partialDeepStrictEqual(parameters, {
    type: 'object', additionalProperties: false,
    properties: {
      item: { type: 'object', required: ['capability', 'objective', 'id'], additionalProperties: false,
        properties: { capability: { type: 'string' }, objective: { type: 'string' }, id: { type: 'string' } },
      },
      briefing: { type: 'string' },
    },
  });
});
