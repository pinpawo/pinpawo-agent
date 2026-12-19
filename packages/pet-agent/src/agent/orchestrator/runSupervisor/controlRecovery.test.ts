import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { MemorySaver } from '@langchain/langgraph';
import { createOrchestratorGraph } from '../runtime/graph';
import { createAgentTestSession } from '../../../testing/agentTestSession';
import { buildOrchestratorRunInput } from '../state';
import { compileAgentRegistry } from '../registry';
import { defineInstructionDocument } from '../../../types/capability';
import { workItemId } from './controlContext';
import { planWorkForFixture } from './testing';
import { readCapabilityExecutions } from '../executionMessages';

class RecoveryModel extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  constructor(private readonly responses: (AIMessage | ((messages: BaseMessage[]) => AIMessage))[]) { super({}); }
  _llmType() { return 'control-recovery'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push([...messages]);
    const response = this.responses.shift();
    const message = typeof response === 'function' ? response(messages) : response;
    if (!message) throw new Error('Unexpected model invocation');
    return { generations: [{ message, text: message.text }] };
  }
}
function call(name: string, args: Record<string, unknown>, id: string) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
}
const task = { capability: 'general', objective: 'Inspect the repository.' };
function delegate(id: string, item = task, briefing = 'Execute the current objective.') {
  return (messages: BaseMessage[]) => call('delegate_capability', planWorkForFixture(messages, item, briefing), id);
}
const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
  name: 'general', description: 'Inspect repositories.', uses: [],
  instructions: defineInstructionDocument({ content: 'Inspect and report evidence.' }),
}] });

test('malformed JSON is not recast as an executable tool call', async () => {
  const invalid = new AIMessage({ content: '',
    invalid_tool_calls: [{ name: 'submit_work', id: 'bad-plan', args: '{"unfinished":', error: 'Invalid JSON', type: 'invalid_tool_call' }] });
  const supervisor = new RecoveryModel([invalid]);
  const executor = new RecoveryModel([]);
  const entry = new RecoveryModel([call('plan_request', { goal: task.objective }, 'entry')]);
  const { checkpoint, threadId } = createAgentTestSession('malformed-json');
  const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor }, checkpoint });
  await assert.rejects(graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    configurable: { thread_id: threadId, registry },
  }), /must reply or explicitly request execution/);
  assert.equal(executor.inputs.length, 0);
  assert.equal(supervisor.inputs.length, 1);
  assert.equal(invalid.tool_calls?.length, 0);
  assert.equal(invalid.invalid_tool_calls?.[0]?.args, '{"unfinished":');
});

test('Supervisor can complete two plan items from one delivery without recording a second execution', async () => {
  const tasks = [task, { ...task, objective: 'Prepare the review.' }];
  const goal = 'Inspect the repository and prepare the review.';
  const supervisor = new RecoveryModel([
    call('submit_work', { source: 'plan', tasks }, 'plan'),
    delegate('execute-A', task, goal),
    call('review_current', { completed: true, reason: 'Inspection complete.' }, 'review-A'),
    call('review_current', { completed: true, reason: 'The same delivery includes the review.' }, 'review-B'),
    new AIMessage('Both tasks complete.'),
  ]);
  const executor = new RecoveryModel([new AIMessage('Repository inspected. Review: all checks passed.')]);
  const entry = new RecoveryModel([call('plan_request', { goal }, 'entry')]);
  const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor }, checkpoint: new MemorySaver() });
  const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(goal)]), {
    configurable: { thread_id: 'shared-delivery', registry },
  });
  assert.deepEqual(result.runSupervisorState.plan.map(item => item.status), ['completed', 'completed']);
  assert.deepEqual(readCapabilityExecutions(result.messages).map(item => item.execution.workItemId),
    [result.runSupervisorState.plan[0].id]);
  assert.equal(executor.inputs.length, 1);
  assert.equal(result.runIterationCount, 1);
  assert.equal(result.runPendingDelegation, null);
});

test('keeping the next item pending retains accepted work and executes only the next task', async () => {
  const tasks = [task, { ...task, objective: 'Prepare the review.' }];
  const supervisor = new RecoveryModel([
    call('submit_work', { source: 'plan', tasks }, 'plan'),
    delegate('execute-A'),
    call('review_current', { completed: true, reason: 'A returned the requested result.' }, 'review-A'),
    call('review_current', { completed: false, reason: 'The review is still missing.' }, 'keep-B'),
    delegate('execute-B', tasks[1], 'Prepare the review using the returned inspection.'),
    call('review_current', { completed: true, reason: 'B returned the requested result.' }, 'review-B'),
    new AIMessage('Both tasks complete.'),
  ]);
  const executor = new RecoveryModel([new AIMessage('Repository inspected.'), new AIMessage('Review prepared.')]);
  const entry = new RecoveryModel([call('plan_request', { goal: task.objective }, 'entry')]);
  const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor }, checkpoint: new MemorySaver() });
  const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    configurable: { thread_id: 'cross-task-review-recovery', registry },
  });
  const feedback = supervisor.inputs.flat().find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'keep-B');
  assert.ok(ToolMessage.isInstance(feedback));
  assert.notEqual(feedback.status, 'error');
  const facts = JSON.parse(feedback.text);
  assert.equal(facts.plan.plan[1].objective, tasks[1].objective);
  assert.deepEqual(facts.plan.plan.map((t: { status: string }) => t.status), ['completed', 'pending']);
  const executions = readCapabilityExecutions(result.messages);
  assert.deepEqual(executions.map(e => e.execution.task), tasks.map(t => t.objective));
  assert.equal(executor.inputs.length, 2);
  const receipt = executor.inputs[1].find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'execute-A');
  assert.ok(ToolMessage.isInstance(receipt));
  const { delivery } = JSON.parse(receipt.text);
  assert.equal(delivery.text, 'Repository inspected.');
  assert.equal(delivery.scope.delegationId, executions[0].execution.delegationId);
  const historicalCalls = supervisor.inputs.at(-1)!.flatMap(m => AIMessage.isInstance(m)
    ? (m.tool_calls ?? []).filter(c => c.name === 'delegate_capability') : []);
  assert.deepEqual(historicalCalls, executions.map(({ call }) => call));
  assert.deepEqual(result.runSupervisorState.plan.map(t => t.status), ['completed', 'completed']);
  assert.equal(executions[1].execution.briefing, 'Prepare the review using the returned inspection.');
  assert.equal(executions[1].execution.task, tasks[1].objective);
});

const planArgs = { source: 'plan', tasks: [task] };
test('new Worker evidence can replace the current item before it is reviewed', async () => {
  const replacement = { ...task, objective: 'Inspect the migrated repository.' };
  const evidence = 'The repository moved to the archive.';
  const supervisor = new RecoveryModel([
    call('submit_work', planArgs, 'start'),
    delegate('inspect'),
    messages => {
      const receipt = messages.find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'inspect');
      assert.ok(ToolMessage.isInstance(receipt));
      assert.equal(JSON.parse(receipt.text).delivery.text, evidence);
      return call('adjust_plan', { tasks: [replacement], reason: evidence, currentTask: 'replace' }, 'relocate');
    },
    delegate('inspect-archive', replacement),
    call('review_current', { completed: true, reason: 'Archive inspected.' }, 'accept-archive'),
    new AIMessage('Archive inspected.'),
  ]);
  const worker = new RecoveryModel([new AIMessage(evidence), new AIMessage('Archived files verified.')]);
  const entry = new RecoveryModel([call('plan_request', { goal: task.objective }, 'entry')]);
  const { checkpoint, threadId } = createAgentTestSession('adjust-from-current-evidence');
  const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: worker }, checkpoint });
  const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    configurable: { thread_id: threadId, registry },
  });
  const statuses = result.runSupervisorState.plan.map(({ id, status }) => [id, status]);
  assert.deepEqual(statuses, [[workItemId(result.runId, 'start'), 'superseded'], [workItemId(result.runId, 'relocate'), 'completed']]);
  assert.deepEqual(readCapabilityExecutions(result.messages).map(({ call, execution }) => [call.id, execution.workItemId]), [
    ['inspect', statuses[0][0]], ['inspect-archive', statuses[1][0]],
  ]);
  assert.equal(worker.inputs.length, 2);
});

for (const { name, badArgs, field } of [
  { name: 'submit_work', badArgs: { ...planArgs, tasks: [{ ...task, id: 'external-task' }] }, field: 'id' },
  { name: 'adjust_plan', badArgs: { tasks: [task], reason: 'Correct the plan.', currentTask: 'append' }, field: 'currentTask' },
  { name: 'adjust_plan', badArgs: { tasks: [task], reason: 'Correct the plan.', currentTask: 'replace', taskId: 'external' }, field: 'taskId' },
  { name: 'review_current', badArgs: { completed: 'yes', reason: 'Evidence returned.' }, field: 'completed' },
  { name: 'delegate_capability', badArgs: {
    briefing: 123,
  }, field: 'briefing' },
]) {
  test(`${name} reports invalid ${field} and correction executes exactly once`, async () => {
    const goodPlan = call('submit_work', { source: 'plan', tasks: [task] }, 'plan');
    const execute = delegate('execute');
    const review = call('review_current', { completed: true, reason: 'Evidence returned.' }, 'review');
    const bad = call(name, badArgs, 'bad');
    const responses = name === 'review_current' ? [goodPlan, execute, bad, review]
      : name === 'delegate_capability' ? [goodPlan, bad, execute, review]
      : [bad, goodPlan, execute, review];
    const supervisor = new RecoveryModel([...responses, new AIMessage('Inspection complete.')]);
    const executor = new RecoveryModel([new AIMessage('Repository evidence.')]);
    const entry = new RecoveryModel([call('plan_request', { goal: task.objective }, 'entry')]);
    const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor }, checkpoint: new MemorySaver() });
    const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
      configurable: { thread_id: `recover-${name}`, registry },
    });
    const feedback = supervisor.inputs.flat().find((m) => ToolMessage.isInstance(m) && m.tool_call_id === 'bad');
    assert.ok(ToolMessage.isInstance(feedback));
    assert.equal(feedback.status, 'error');
    assert.equal(feedback.name, name);
    assert.match(feedback.text, new RegExp(field));
    assert.equal(executor.inputs.length, 1);
    assert.equal(readCapabilityExecutions(result.messages).length, 1);
    assert.equal(result.runSupervisorState.plan.length, 1);
    assert.equal(result.runSupervisorState.plan[0].status, 'completed');
    assert.equal(result.runSupervisorState.plan[0].objective, task.objective);
    assert.notEqual(result.runSupervisorState.plan[0].id, 'external-task');
    assert.equal(result.messages.at(-1)?.text, 'Inspection complete.');
  });
}

for (const name of ['submit_work', 'unknown_tool']) test(`repeated ${name} errors respect the caller loop limit without executing work`, async () => {
  const supervisor = new RecoveryModel(Array.from({ length: 30 }, (_, i) =>
    call(name, { source: 'plan', tasks: [{ ...task, id: 'unexpected' }] }, `bad-${i}`)));
  const executor = new RecoveryModel([]);
  const entry = new RecoveryModel([call('plan_request', { goal: task.objective }, 'entry')]);
  const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor }, checkpoint: new MemorySaver() });
  await assert.rejects(graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    recursionLimit: 12, configurable: { thread_id: 'bounded-correction', registry },
  }), /Recursion limit/);
  assert.ok(supervisor.inputs.length > 1 && supervisor.inputs.length < 12);
  assert.equal(executor.inputs.length, 0);
});

for (const phase of ['entry', 'boundary']) {
  for (const name of ['unknown_tool', 'capability_details']) {
    test(`${phase}: ${name} is corrected in the same run with exactly one delegation`, async () => {
      const plan = call('submit_work', { source: 'plan', tasks: [task] }, 'plan');
      const execute = delegate('execute');
      const review = call('review_current', { completed: true, reason: 'Evidence returned.' }, 'review');
      const bad = call(name, {}, 'unknown');
      const responses = phase === 'entry' ? [bad, plan, execute, review] : [plan, execute, bad, review];
      const supervisor = new RecoveryModel([...responses, new AIMessage('Inspection complete.')]);
      const executor = new RecoveryModel([new AIMessage('Repository evidence.')]);
      const entry = new RecoveryModel([call('plan_request', { goal: task.objective }, 'entry')]);
      const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor }, checkpoint: new MemorySaver() });
      const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
        configurable: { thread_id: `unknown-${phase}-${name}`, registry },
      });
      const feedback = supervisor.inputs.flat().find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'unknown');
      assert.ok(ToolMessage.isInstance(feedback));
      assert.equal(feedback.status, 'error');
      assert.equal(feedback.name, name);
      assert.equal(executor.inputs.length, 1);
      assert.equal(readCapabilityExecutions(result.messages).length, 1);
      assert.equal(result.runSupervisorState.plan.length, 1);
      assert.equal(result.runSupervisorState.plan[0].status, 'completed');
      assert.equal(result.messages.at(-1)?.text, 'Inspection complete.');
    });
  }
}

test('malformed and forged delegate calls are corrected before a single Supervisor delegation', async () => {
  const copied = call('delegate_capability', { control: { name: 'execute_current', args: {} },
    execution: { workItemId: 'invented', capability: 'unauthorized' } }, 'copied-history');
  const flat = call('delegate_capability', { ...task, briefing: 'Inspect the repository.' }, 'flat-fields');
  const forged = [
    call('delegate_capability', { item: { ...task, id: 'invented' } }, 'item'),
    call('delegate_capability', { origin: { source: 'independent' } }, 'source'),
    call('delegate_capability', { goal: 'A different goal.' }, 'goal'),
  ];
  const supervisor = new RecoveryModel([
    call('submit_work', { source: 'plan', tasks: [task] }, 'plan'),
    copied, flat,
    ...forged,
    delegate('delegate', task, 'Inspect the repository.'),
    call('review_current', { completed: true, reason: 'Evidence returned.' }, 'review'),
    new AIMessage('Inspection complete.'),
  ]);
  const executor = new RecoveryModel([new AIMessage('Verified implementation evidence.')]);
  const entry = new RecoveryModel([call('plan_request', { goal: task.objective }, 'entry')]);
  const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor }, checkpoint: new MemorySaver() });
  const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    configurable: { thread_id: 'copied-handoff', registry },
  });
  for (const id of ['copied-history', 'flat-fields', ...forged.map(message => message.tool_calls![0].id!)]) {
    const feedback = result.messages.filter((m): m is ToolMessage => ToolMessage.isInstance(m) && m.tool_call_id === id);
    assert.equal(feedback.length, 1);
    assert.equal(feedback[0].status, 'error');
  }
  const executions = readCapabilityExecutions(result.messages);
  assert.equal(executions.length, 1);
  assert.equal(executor.inputs.length, 1);
  assert.equal(executions[0].execution.task, task.objective);
  const returnView = supervisor.inputs.at(-1)!;
  const rejectedCalls = returnView.flatMap(m => AIMessage.isInstance(m) ? m.tool_calls ?? [] : [])
    .filter(c => c.id === 'copied-history');
  assert.deepEqual(rejectedCalls, copied.tool_calls);
  const actualResults = returnView.filter(m => ToolMessage.isInstance(m) && m.tool_call_id === executions[0].call.id);
  assert.equal(actualResults.length, 1);
  assert.ok(executor.inputs[0].some(m => m.text.includes(task.objective)));
});

test('briefing is prepared at delegation time while the plan retains its objective', async () => {
  const briefing = '  # Work request\n\n' + 'Keep this evidence and its formatting.\n'.repeat(100) + '\nReturn verified results.  ';
  const supervisor = new RecoveryModel([
    call('submit_work', { source: 'plan', tasks: [task] }, 'plan'),
    messages => call('delegate_capability', { ...planWorkForFixture(messages, task, briefing), priorDelegationIds: ['unknown'] }, 'overridden'),
    messages => call('delegate_capability', { ...planWorkForFixture(messages, task, briefing), briefing: ' \n ' }, 'blank'),
    call('delegate_capability', { guidance: 'Old optional argument.' }, 'legacy'),
    delegate('delegate', task, briefing),
    call('review_current', { completed: true, reason: 'Evidence returned.' }, 'review'),
    new AIMessage('Inspection complete.'),
  ]);
  const executor = new RecoveryModel([new AIMessage('Verified result.')]);
  const entry = new RecoveryModel([call('plan_request', { goal: task.objective }, 'entry')]);
  const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor }, checkpoint: new MemorySaver() });
  const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    configurable: { thread_id: 'required-briefing', registry },
  });
  for (const id of ['overridden', 'blank', 'legacy']) {
    const feedback = supervisor.inputs.flat().find(m => ToolMessage.isInstance(m) && m.tool_call_id === id);
    assert.ok(ToolMessage.isInstance(feedback));
    assert.equal(feedback.status, 'error');
  }
  assert.equal(executor.inputs.length, 1);
  assert.ok(executor.inputs[0].some(m => m.text.includes(briefing)));
  const records = readCapabilityExecutions(result.messages);
  assert.equal(records.length, 1);
  assert.equal(records[0].execution.task, task.objective);
  assert.equal(records[0].execution.briefing, briefing);
  assert.equal(result.runSupervisorState.plan[0].objective, task.objective);
});

test('a fresh Entry rejects obsolete nested revision arguments and executes the flat adjustment', async () => {
  const followUp = { capability: 'general', objective: 'Update the readme.' };
  const supervisor = new RecoveryModel([
    call('submit_work', { source: 'plan', tasks: [task] }, 'plan'),
    delegate('execute'),
    call('review_current', { completed: true, reason: 'Evidence returned.' }, 'review'),
    new AIMessage('Inspection complete.'),
    call('submit_work', { source: 'plan', tasks: [followUp], revision: {
      reason: 'User asked for new work.', currentTask: 'replace',
    } }, 'obsolete-submit'),
    call('adjust_plan', { tasks: [followUp], reason: 'User asked for new work.', currentTask: 'replace' }, 'revise-empty'),
    delegate('execute-follow-up', followUp, 'Update the readme.'),
    call('review_current', { completed: true, reason: 'Readme updated.' }, 'review-follow-up'),
    new AIMessage('Readme updated.'),
  ]);
  const executor = new RecoveryModel([new AIMessage('Repository evidence.'), new AIMessage('Readme updated.')]);
  const entry = new RecoveryModel([
    call('plan_request', { goal: task.objective }, 'entry'),
    call('plan_request', { goal: followUp.objective }, 'entry-follow-up'),
  ]);
  const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor }, checkpoint: new MemorySaver() });
  const config = { configurable: { thread_id: 'follow-up-after-rejection', registry } };
  await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), config);
  const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(followUp.objective)]), config);

  const receipt = (id: string) => result.messages.find(m => ToolMessage.isInstance(m) && m.tool_call_id === id);
  const revision = receipt('revise-empty');
  assert.ok(ToolMessage.isInstance(revision));
  assert.equal(revision.name, 'adjust_plan');
  assert.notEqual(revision.status, 'error');
  const rejected = receipt('obsolete-submit');
  assert.ok(ToolMessage.isInstance(rejected));
  assert.equal(rejected.status, 'error');
  assert.equal(rejected.name, 'submit_work');
  assert.match(rejected.text, /revision/);
  const freshId = workItemId(result.runId, 'revise-empty');
  assert.deepEqual(result.runSupervisorState, { runId: result.runId, goal: followUp.objective,
    plan: [{ ...followUp, id: freshId, status: 'completed' }] });
  const resumed = readCapabilityExecutions(result.messages).filter(e => e.metadata.runId === result.runId);
  assert.deepEqual(resumed.map(e => [e.call.id, e.execution.workItemId]), [['execute-follow-up', freshId]]);
  assert.equal(executor.inputs.length, 2);
  assert.equal(result.messages.at(-1)?.text, 'Readme updated.');
});
