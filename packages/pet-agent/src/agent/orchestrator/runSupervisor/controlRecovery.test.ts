import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { MemorySaver } from '@langchain/langgraph';
import { createOrchestratorGraph } from '../runtime/graph';
import { buildOrchestratorRunInput } from '../state';
import { compileAgentRegistry } from '../registry';
import { defineInstructionDocument } from '../../../types/capability';
import { identity } from './controlContext';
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
const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
  name: 'general', description: 'Inspect repositories.', uses: [],
  instructions: defineInstructionDocument({ content: 'Inspect and report evidence.' }),
}] });

test('Supervisor rejects an unknown capability and unplanned delegation before execution', async () => {
  const supervisor = new RecoveryModel([
    call('submit_plan', { tasks: [{ ...task, capability: 'not_registered' }] }, 'unknown-capability'),
    call('delegate_capability', { briefing: 'Try the selected item.' }, 'unplanned'),
    (messages) => {
      const feedback = messages.filter(ToolMessage.isInstance);
      assert.match(feedback.find(m => m.tool_call_id === 'unknown-capability')?.text ?? '', /outside the current catalog/);
      assert.match(feedback.find(m => m.tool_call_id === 'unplanned')?.text ?? '', /There is no planned task to execute/);
      return new AIMessage('Requested capability is unavailable.');
    },
  ]);
  const executor = new RecoveryModel([]);
  const entry = new RecoveryModel([call('plan_request', { goal: task.objective }, 'entry')]);
  const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor } });
  const output = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    configurable: { thread_id: 'unknown-capability', registry },
  });
  assert.equal(executor.inputs.length, 0);
  assert.deepEqual(output.runSupervisorState.plan, []);
  assert.equal(output.messages.at(-1)?.text, 'Requested capability is unavailable.');
});

test('malformed JSON is not recast as an executable tool call', async () => {
  const invalid = new AIMessage({ content: '',
    invalid_tool_calls: [{ name: 'submit_plan', id: 'bad-plan', args: '{"unfinished":', error: 'Invalid JSON', type: 'invalid_tool_call' }] });
  const supervisor = new RecoveryModel([invalid]);
  const executor = new RecoveryModel([]);
  const entry = new RecoveryModel([call('plan_request', { goal: task.objective }, 'entry')]);
  const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor } });
  await assert.rejects(graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    configurable: { thread_id: 'malformed-json', registry },
  }), /must reply or explicitly request execution/);
  assert.equal(executor.inputs.length, 0);
  assert.equal(supervisor.inputs.length, 1);
  assert.equal(invalid.tool_calls?.length, 0);
  assert.equal(invalid.invalid_tool_calls?.[0]?.args, '{"unfinished":');
});

test('reviewing the next unexecuted task returns feedback, retains accepted work and executes only the next task', async () => {
  const tasks = [task, { ...task, objective: 'Prepare the review.' }];
  const supervisor = new RecoveryModel([
    call('submit_plan', { tasks }, 'plan'),
    call('delegate_capability', { briefing: 'Execute the current objective.' }, 'execute-A'),
    call('review_current', { completed: true, reason: 'A returned the requested result.' }, 'review-A'),
    call('review_current', { completed: true, reason: 'Reuse A for B.' }, 'review-B-too-early'),
    call('delegate_capability', {
      briefing: 'Prepare the review using the returned inspection.',
    }, 'execute-B'),
    call('review_current', { completed: true, reason: 'B returned the requested result.' }, 'review-B'),
    new AIMessage('Both tasks complete.'),
  ]);
  const executor = new RecoveryModel([new AIMessage('Repository inspected.'), new AIMessage('Review prepared.')]);
  const entry = new RecoveryModel([call('plan_request', { goal: task.objective }, 'entry')]);
  const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor }, checkpoint: new MemorySaver() });
  const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    configurable: { thread_id: 'cross-task-review-recovery', registry },
  });
  const feedback = supervisor.inputs.flat().find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'review-B-too-early');
  assert.ok(ToolMessage.isInstance(feedback));
  assert.equal(feedback.status, 'error');
  const facts = JSON.parse(feedback.text);
  assert.equal(facts.currentTask.objective, tasks[1].objective);
  assert.deepEqual(facts.plan.plan.map((t: { status: string }) => t.status), ['completed', 'pending']);
  const executions = readCapabilityExecutions(result.messages);
  assert.deepEqual(executions.map(e => e.execution.task), tasks.map(t => t.objective));
  assert.equal(executor.inputs.length, 2);
  assert.ok(executor.inputs[1].some(m => ToolMessage.isInstance(m) && m.text.includes('Repository inspected.')),
    'the next executor can read the previous delivery without copying it into its task');
  assert.ok(executor.inputs[1].some(m => m._getType() === 'system' && m.text.includes(executions[0].execution.delegationId)));
  const historicalCalls = supervisor.inputs.at(-1)!.flatMap(m => AIMessage.isInstance(m)
    ? (m.tool_calls ?? []).filter(c => c.name === 'delegate_capability') : []);
  assert.equal(historicalCalls.length, 2);
  assert.deepEqual(historicalCalls[1].args, executions[1].call.args);
  assert.deepEqual(result.runSupervisorState.plan.map(t => t.status), ['completed', 'completed']);
  assert.equal(executions[1].execution.briefing, 'Prepare the review using the returned inspection.');
  assert.equal(executions[1].execution.task, tasks[1].objective);
});

for (const name of ['submit_plan', 'adjust_plan', 'review_current', 'delegate_capability']) {
  test(`${name} schema error reaches the model and correction executes exactly once`, async () => {
    const badArgs = name === 'submit_plan' ? { tasks: [{ ...task, planItemId: 'external-task' }] }
      : name === 'adjust_plan' ? { reason: 'Correct the plan.', currentTask: 'replace', tasks: [{ ...task, planItemId: 'external-task' }] }
      : name === 'review_current' ? { completed: 'yes', reason: 'Evidence returned.' }
      : { briefing: 123 };
    const goodPlan = call('submit_plan', { tasks: [task] }, 'plan');
    const execute = call('delegate_capability', { briefing: 'Execute the current objective.' }, 'execute');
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
    assert.match(feedback.text, new RegExp(name === 'review_current' ? 'completed' : name === 'delegate_capability' ? 'briefing' : 'planItemId'));
    assert.equal(executor.inputs.length, 1);
    assert.equal(readCapabilityExecutions(result.messages).length, 1);
    assert.equal(result.runSupervisorState.plan.length, 1);
    assert.equal(result.runSupervisorState.plan[0].status, 'completed');
    assert.equal(result.runSupervisorState.plan[0].objective, task.objective);
    assert.equal('planItemId' in result.runSupervisorState.plan[0], false);
    assert.equal(result.messages.at(-1)?.text, 'Inspection complete.');
  });
}

for (const name of ['submit_plan', 'unknown_tool']) test(`repeated ${name} errors respect the caller loop limit without executing work`, async () => {
  const supervisor = new RecoveryModel(Array.from({ length: 30 }, (_, i) =>
    call(name, { tasks: [{ ...task, planItemId: 'unexpected' }] }, `bad-${i}`)));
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
    // capability_details is unavailable only at Boundary without new input.
    if (phase === 'entry' && name === 'capability_details') continue;
    test(`${phase}: ${name} is corrected in the same run with exactly one delegation`, async () => {
      const plan = call('submit_plan', { tasks: [task] }, 'plan');
      const execute = call('delegate_capability', { briefing: 'Execute the current objective.' }, 'execute');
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

test('copied internal handoff parameters are corrected before a single Supervisor delegation', async () => {
  const supervisor = new RecoveryModel([
    call('submit_plan', { tasks: [task] }, 'plan'),
    call('delegate_capability', { control: { name: 'execute_current', args: {} },
      execution: { planItemId: 'invented', capability: 'unauthorized' } }, 'copied-history'),
    call('delegate_capability', { briefing: 'Inspect the repository.' }, 'delegate'),
    call('review_current', { completed: true, reason: 'Evidence returned.' }, 'review'),
    new AIMessage('Inspection complete.'),
  ]);
  const executor = new RecoveryModel([new AIMessage('Verified implementation evidence.')]);
  const entry = new RecoveryModel([call('plan_request', { goal: task.objective }, 'entry')]);
  const graph = createOrchestratorGraph({ models: { act: supervisor, answer: entry, subagent: executor }, checkpoint: new MemorySaver() });
  const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.objective)]), {
    configurable: { thread_id: 'copied-handoff', registry },
  });
  const feedback = supervisor.inputs.flat().find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'copied-history');
  assert.ok(ToolMessage.isInstance(feedback));
  assert.equal(feedback.status, 'error');
  const executions = readCapabilityExecutions(result.messages);
  assert.equal(executions.length, 1);
  assert.equal(executor.inputs.length, 1);
  assert.equal(executions[0].execution.task, task.objective);
  const returnView = supervisor.inputs.at(-1)!;
  const actualResults = returnView.filter(m => ToolMessage.isInstance(m) && m.tool_call_id === executions[0].call.id);
  assert.equal(actualResults.length, 1);
  assert.ok(executor.inputs[0].some(m => m.text.includes(task.objective)));
});

test('briefing is prepared at delegation time while the plan retains its objective', async () => {
  const briefing = '  # Work request\n\n' + 'Keep this evidence and its formatting.\n'.repeat(100) + '\nReturn verified results.  ';
  const supervisor = new RecoveryModel([
    call('submit_plan', { tasks: [task] }, 'plan'),
    call('delegate_capability', { priorDelegationIds: ['unknown'], briefing }, 'overridden'),
    call('delegate_capability', { briefing: ' \n ' }, 'blank'),
    call('delegate_capability', { guidance: 'Old optional argument.' }, 'legacy'),
    call('delegate_capability', { briefing }, 'delegate'),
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

test('a follow-up run plans fresh work after a rejected delegation instead of asking the user again', async () => {
  const followUp = { capability: 'general', objective: 'Update the readme.' };
  const supervisor = new RecoveryModel([
    call('submit_plan', { tasks: [task] }, 'plan'),
    call('delegate_capability', { briefing: 'Execute the current objective.' }, 'execute'),
    call('review_current', { completed: true, reason: 'Evidence returned.' }, 'review'),
    new AIMessage('Inspection complete.'),
    // The follow-up run delegates before registering any new work.
    call('delegate_capability', { briefing: 'Update the readme.' }, 'premature'),
    call('adjust_plan', { reason: 'User asked for new work.', currentTask: 'replace',
      tasks: [followUp] }, 'adjust'),
    call('delegate_capability', { briefing: 'Update the readme.' }, 'execute-follow-up'),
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
  const supervisorCallsBefore = supervisor.inputs.length;
  const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(followUp.objective)]), config);

  // plan_request retired the previous run's plan, so Entry shows no plan at all.
  const followUpEntryInput = supervisor.inputs[supervisorCallsBefore].at(-1)!.text;
  assert.doesNotMatch(followUpEntryInput, /Inspect the repository/);
  const rejected = supervisor.inputs.flat().find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'premature');
  assert.ok(ToolMessage.isInstance(rejected));
  assert.match(rejected.text, /There is no planned task to execute/);
  // The cleared snapshot gives the recovered plan this run's request as its goal.
  const adjusted = supervisor.inputs.flat().find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'adjust');
  assert.ok(ToolMessage.isInstance(adjusted));
  assert.notEqual(adjusted.status, 'error');
  assert.equal(result.runSupervisorState.goal, followUp.objective);
  assert.deepEqual(result.runSupervisorState.plan.map(t => t.objective), [followUp.objective]);
  assert.deepEqual(readCapabilityExecutions(result.messages).map(e => e.execution.task), [task.objective, followUp.objective]);
  assert.equal(executor.inputs.length, 2);
  assert.equal(result.messages.at(-1)?.text, 'Readme updated.');
});
