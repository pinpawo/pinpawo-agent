import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { tool } from '@langchain/core/tools';
import { Command, MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { buildReviewSpec } from '../../../../src/types/reviewSpec';
import { defineInstructionDocument } from '../../../../src/types/capability';
import { queryAgentMessages } from '../../../../src/agent/messages';
import { readCapabilityExecutionRecord, readCapabilityExecutions } from '../../../../src/agent/orchestrator/executionMessages';
import { readPendingInterrupt } from '../../../../src/agent/orchestrator/interrupt';
import { readReplyDeliverables } from '../../../../src/agent/orchestrator/replyDeliverables';
import { compileAgentRegistry } from '../../../../src/agent/orchestrator/registry';
import { ORCHESTRATOR_MAX_ITERATIONS } from '../../../../src/agent/orchestrator/runtime/constants';
import { createOrchestratorGraph } from '../../../../src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../src/agent/orchestrator/state';
import { createRunSupervisorAgent } from '../../../../src/agent/orchestrator/runSupervisor/agent';
import { workItemId } from '../../../../src/agent/orchestrator/runSupervisor/controlContext';
import type { RunSupervisorRunner } from '../../../../src/agent/orchestrator/runSupervisor/runner';
import type { RunSupervisorState } from '../../../../src/agent/orchestrator/runSupervisor/state';
import { readCapabilityCall } from '../../../support/runSupervisor/execution';

function call(name: string, args: Record<string, unknown>, id: string) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
}

function submissionIds(messages: readonly BaseMessage[]) {
  return messages.flatMap(message => {
    if (AIMessage.isInstance(message)) {
      return (message.tool_calls ?? []).filter(call => call.name === 'submit_work').map(call => call.id);
    }
    return ToolMessage.isInstance(message) && message.name === 'submit_work' ? [message.tool_call_id] : [];
  });
}

class Model extends BaseChatModel {
  readonly seen: BaseMessage[][] = [];
  readonly toolNames: string[][] = [];
  constructor(private readonly replies: AIMessage[]) { super({}); }
  _llmType() { return 'tested-supervisor'; }
  bindTools(tools: { name?: string }[]) {
    this.toolNames.push(tools.flatMap(({ name }) => name ? [name] : []));
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    this.seen.push(messages);
    const message = this.replies.shift();
    assert.ok(message, 'unexpected model call');
    return { generations: [{ message, text: message.text }] };
  }
}

const oldPlan: RunSupervisorState = {
  runId: 'old-run', goal: 'Old goal', adjustedGoal: 'Calibrated old goal',
  plan: [
    { id: 'old-completed', capability: 'inspection', objective: 'Previously completed', status: 'completed' },
    { id: 'old-replaced', capability: 'inspection', objective: 'Previously replaced', status: 'superseded' },
    { id: 'old-plan-item', capability: 'verification', objective: 'Old task', status: 'pending' },
    { id: 'old-later', capability: 'inspection', objective: 'Later task', status: 'pending' },
  ],
};
const work = {
  capability: 'verification',
  objective: 'Verify the current finding.',
  briefing: '  # Evidence to verify\n\nKeep the source format.\nReturn a single verified attachment.  ',
};
const request = 'Verify only the current finding.';
const supervisorTools = ['adjust_plan', 'capability_details', 'delegate_capability', 'review_current', 'submit_plan', 'submit_work'];

function enterOnce(supervisor: Model): RunSupervisorRunner {
  const runner = createRunSupervisorAgent({ model: supervisor });
  return { invoke: (input, config) => runner.invoke(input.work === 'once' ? input
    : { ...input, work: 'once', mode: 'entry' }, config) };
}

test('Once can reply after preparing work without executing it', async () => {
  const registry = compileAgentRegistry({
    toolkits: [],
    capabilities: [{
      name: work.capability, description: 'Verification', uses: [],
      instructions: defineInstructionDocument({ content: 'Verify.' }),
    }],
  });
  const supervisor = new Model([call('submit_work', work, 'prepare-only'), new AIMessage('Which finding should I verify?')]);
  const executor = new Model([]);
  const graph = createOrchestratorGraph({
    models: { act: supervisor, answer: new Model([]), subagent: executor },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: enterOnce(supervisor),
  });
  const options = { configurable: { thread_id: 'once-prepare-only', registry } };
  await graph.updateState(options, { ...buildOrchestratorRunInput([new HumanMessage(request)]),
    runUserRequest: request, runSupervisorState: structuredClone(oldPlan) }, 'delegationBoundary');
  const output = await graph.invoke(null, options);

  const history = queryAgentMessages(output.messages);
  assert.deepEqual(submissionIds(history.supervisor(output.runId).select().messages), ['prepare-only', 'prepare-only']);
  assert.deepEqual(submissionIds(history.main().select().messages), []);
  assert.equal(output.messages.at(-1)?.text, 'Which finding should I verify?');
  assert.deepEqual(output.runSupervisorState, oldPlan);
  assert.equal('independentWork' in output, false);
  assert.equal(output.runIterationCount, 0);
  assert.equal(executor.seen.length, 0);
  assert.deepEqual(readCapabilityExecutions(output.messages), []);
});

test('Plan and Once can submit independent work until the shared Root execution budget is exhausted', async () => {
  const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
    name: work.capability, description: 'Verification', uses: [],
    instructions: defineInstructionDocument({ content: 'Verify.' }),
  }] });
  const followUp = { capability: work.capability, objective: 'Verify the follow-up.', briefing: 'Check the second finding.' };
  const supervisor = new Model([
    call('submit_work', work, 'provider-submit'), call('delegate_capability', work, 'plan-call'),
    call('delegate_capability', work, 'stale-work'),
    call('submit_work', followUp, 'provider-submit'), call('delegate_capability', followUp, 'once-call'),
    call('submit_work', work, 'last-submit'), call('delegate_capability', work, 'over-budget'),
    new AIMessage('Two verifications completed.'),
  ]);
  const executor = new Model([new AIMessage('First verification.'), new AIMessage('Second verification.')]);
  const runner = createRunSupervisorAgent({ model: supervisor });
  const turns: string[] = [];
  const graph = createOrchestratorGraph({
    models: { act: supervisor, answer: new Model([]), subagent: executor }, checkpoint: new MemorySaver(),
    runSupervisorRunner: { invoke: (input, config) => {
      turns.push(input.work);
      return runner.invoke(input, config);
    } },
  });
  const options = { configurable: { thread_id: 'shared-work-budget', registry } };
  await graph.updateState(options, { ...buildOrchestratorRunInput([new HumanMessage(request)]),
    runIterationCount: ORCHESTRATOR_MAX_ITERATIONS - 2, runUserRequest: request,
    runSupervisorState: structuredClone(oldPlan) }, 'delegationBoundary');
  const output = await graph.invoke(null, options);

  assert.deepEqual(turns, ['plan', 'once', 'once']);
  assert.deepEqual(output.runSupervisorState, oldPlan);
  assert.equal(output.runIterationCount, ORCHESTRATOR_MAX_ITERATIONS);
  assert.equal(executor.seen.length, 2);
  const executions = readCapabilityExecutions(output.messages);
  assert.equal(executions.length, 2);
  assert.notEqual(executions[0].execution.workItemId, executions[1].execution.workItemId);
  const history = queryAgentMessages(output.messages);
  const ids = submissionIds(history.supervisor(output.runId).select().messages);
  const [firstId, , secondId] = ids;
  assert.ok(firstId && secondId);
  assert.equal(firstId, 'provider-submit');
  assert.notEqual(secondId, firstId);
  assert.deepEqual(ids, [firstId, firstId, secondId, secondId, 'last-submit', 'last-submit']);
  assert.deepEqual(submissionIds(history.main().select().messages), []);
  assert.deepEqual(submissionIds(executor.seen.flat()), []);
  assert.equal('independentWork' in output, false);
  // The next invocation sees the submission pair but has no prepared item to execute.
  assert.deepEqual(submissionIds(supervisor.seen[2]), [firstId, firstId]);
  const stale = supervisor.seen[3].find(message => ToolMessage.isInstance(message) && message.tool_call_id === 'stale-work');
  assert.ok(ToolMessage.isInstance(stale));
  assert.equal(stale.status, 'error');
  assert.deepEqual(executions.map(({ call, execution }) => [
    call.id, execution.workItemId, execution.task, execution.briefing, execution.independent,
  ]), [
    ['plan-call', workItemId(output.runId, firstId), work.objective, work.briefing, true],
    ['once-call', workItemId(output.runId, secondId), followUp.objective, followUp.briefing, true],
  ]);
  const refused = supervisor.seen.at(-1)!.find(message => ToolMessage.isInstance(message) && message.tool_call_id === 'over-budget');
  assert.ok(ToolMessage.isInstance(refused));
  assert.equal(refused.status, 'error');
  assert.equal(output.messages.at(-1)?.text, 'Two verifications completed.');
});

for (const decision of ['approve', 'reject', 'cancel'] as const) test(`Once: explicitly delegates prepared work and settles approval with ${decision}`, async () => {
  const approve = decision === 'approve';
  let executions = 0;
  let boundaries = 0;
  const publish = tool(() => {
    executions += 1;
    return 'Verified.';
  }, { name: 'verify_finding', description: 'Verify finding', schema: z.object({}) });
  const deliverables = [{ uri: 'artifact://test/verified.txt' }];
  const registry = compileAgentRegistry({
    toolkits: [{
      name: 'reviewed', description: 'Reviewed work',
      getResult: () => ({ deliverables }),
      tools: [{ tool: publish, review: { request: () => buildReviewSpec({
        view: { kind: 'plain', body: 'Verify this finding?' },
        options: [
          { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
          { id: 'reject', label: 'Reject', decision: { type: 'reject' } },
        ],
      }) } }],
    }],
    capabilities: [
      { name: 'inspection', description: 'Inspection', uses: [], instructions: defineInstructionDocument({ content: 'Inspect.' }) },
      { name: 'verification', description: 'Verification', uses: ['reviewed'], instructions: defineInstructionDocument({ content: 'Verify.' }) },
    ],
  });
  const dispatch = call('delegate_capability', work, 'native-once');
  const supervisor = new Model([
    call('delegate_capability', { ...work, objective: 'Old task' }, 'before-submit'),
    call('submit_work', work, 'submit'),
    call('submit_work', { ...work, capability: 'unlisted' }, 'unavailable-work'),
    call('delegate_capability', {}, 'empty-args'),
    call('delegate_capability', { ...work, capability: 'inspection' }, 'wrong-capability'),
    call('delegate_capability', { ...work, objective: 'Use another objective.' }, 'wrong-objective'),
    call('delegate_capability', { ...work, briefing: 'Override the submitted briefing.' }, 'wrong-briefing'),
    dispatch,
    ...(approve ? [new AIMessage('Verified once.')] : []),
  ]);
  const executor = new Model([call('verify_finding', {}, 'inner-check'), ...(approve ? [new AIMessage('Evidence verified.')] : [])]);
  const entry = new Model([]);
  const config = {
    models: { act: supervisor, answer: entry, subagent: executor },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: enterOnce(supervisor),
  };
  const graph = createOrchestratorGraph(config);
  const opts = { configurable: { thread_id: `once-${decision}`, registry, onDelegationComplete: () => { boundaries++; },
    reviewCapabilities: { humanReview: true, sessionAuthorization: false },
    globalReviewPolicy: { mode: 'require_authorization' } } };
  // Exercise the real Root graph and production Supervisor node without
  // registering an Entry Once tool, which belongs to the next PR.
  const seed = await graph.updateState(opts, { ...buildOrchestratorRunInput([new HumanMessage(request)]),
    runIterationCount: ORCHESTRATOR_MAX_ITERATIONS - 1,
    runUserRequest: request, runSupervisorState: structuredClone(oldPlan) }, 'delegationBoundary');
  await graph.invoke(null, { ...opts, configurable: { ...opts.configurable, ...seed.configurable } });
  const paused = await graph.getState(opts);
  assert.deepEqual(paused.values.runSupervisorState, oldPlan);
  assert.equal('independentWork' in paused.values, false);
  const pausedHistory = queryAgentMessages(paused.values.messages);
  assert.deepEqual(submissionIds(pausedHistory.main().select().messages), []);
  assert.deepEqual(submissionIds(pausedHistory.supervisor(paused.values.runId).select().messages),
    ['submit', 'submit', 'unavailable-work', 'unavailable-work']);
  assert.equal(executions, 0);
  assert.equal(boundaries, 0);
  assert.equal(supervisor.seen.length, 8);
  assert.deepEqual([...supervisor.toolNames[0]].sort(), supervisorTools);
  const submitted = supervisor.seen[2].find((message): message is ToolMessage => ToolMessage.isInstance(message)
    && message.tool_call_id === 'submit');
  assert.ok(submitted);
  const submittedId = workItemId(paused.values.runId, submitted.tool_call_id);
  assert.deepEqual(JSON.parse(submitted.text), { id: submittedId, ...work });
  const invalidCalls = supervisor.seen.at(-1)!.filter((message): message is ToolMessage =>
    ToolMessage.isInstance(message) && message.status === 'error');
  assert.deepEqual(invalidCalls.map(message => message.tool_call_id),
    ['before-submit', 'unavailable-work', 'empty-args', 'wrong-capability', 'wrong-objective', 'wrong-briefing']);
  const pending = readCapabilityCall(paused.values);
  const [native] = dispatch.tool_calls!;
  assert.equal(pending.id, native.id);
  assert.equal(pending.task, native.args.objective);
  assert.equal(pending.capability, native.args.capability);
  assert.equal(pending.briefing, native.args.briefing);
  assert.equal(pending.workItemId, submittedId);
  assert.notEqual(pending.workItemId, pending.id);
  assert.equal(executor.seen.length, 1);
  assert.ok(executor.seen[0].some(m => m.text.includes(request) && !m.text.includes(oldPlan.adjustedGoal!)));
  assert.ok(executor.seen[0].some(m => m.text.includes(work.briefing)));

  const review = readPendingInterrupt(paused);
  assert.ok(review);
  const output = await createOrchestratorGraph(config).invoke(new Command({
    resume: { [review.interruptId]: decision === 'cancel' ? { action: 'cancel' }
      : { decisions: [{ reviewId: 'tool-review:verify_finding:inner-check', selectedOptionId: decision }] } },
  }), opts);
  assert.equal(executions, approve ? 1 : 0);
  assert.equal(boundaries, approve ? 1 : 0);
  assert.deepEqual(output.runSupervisorState, oldPlan);
  assert.equal(output.runIterationCount, ORCHESTRATOR_MAX_ITERATIONS);
  assert.equal('independentWork' in output, false);
  assert.equal(entry.seen.length, 0);
  const [result, extra] = readCapabilityExecutions(output.messages);
  assert.equal(extra, undefined);
  assert.equal(result.call.id, pending.id);
  assert.equal(result.execution.independent, true);
  assert.equal(result.execution.workItemId, submittedId);
  assert.equal(result.execution.task, pending.task);
  assert.equal(result.execution.briefing, work.briefing);
  assert.deepEqual(result.call.args, {
    item: { id: submittedId, capability: work.capability, objective: work.objective },
    goal: request, briefing: work.briefing, origin: { source: 'independent' },
  });
  assert.equal(result.result.reviewDecision, approve ? undefined : decision);
  if (approve) {
    assert.equal(supervisor.seen.length, 9);
    assert.deepEqual([...supervisor.toolNames.at(-1)!].sort(), supervisorTools);
    const receipt = supervisor.seen.at(-1)!.find(message => ToolMessage.isInstance(message)
      && message.tool_call_id === pending.id);
    assert.ok(ToolMessage.isInstance(receipt));
    assert.equal(receipt.status, 'success');
    assert.deepEqual(readCapabilityExecutionRecord(receipt), { kind: 'executed', execution: result.execution, result: result.result });
    assert.equal(output.messages.at(-1)?.text, 'Verified once.');
    assert.deepEqual(readReplyDeliverables(output.messages.at(-1)), deliverables);
  } else {
    assert.equal(supervisor.seen.length, 8);
    assert.deepEqual(readReplyDeliverables(output.messages.at(-1)), []);
  }
});

for (const resume of ['missing-delivery', 'capability-unavailable'] as const) test(`Once: ${resume} preserves the old plan and returns a paired failure`, async () => {
  const registry = compileAgentRegistry({
    toolkits: [],
    capabilities: [{
      name: 'verification', description: 'Verification', uses: [],
      instructions: defineInstructionDocument({ content: 'Verify.' }),
    }],
  });
  const supervisor = new Model([
    call('submit_work', work, 'submit'),
    call('delegate_capability', work, 'once-failure'),
    new AIMessage({ content: 'Could not verify this finding.',
      additional_kwargs: { deliverables: [{ uri: 'artifact://invented/result.txt' }] } }),
  ]);
  const executor = new Model(resume === 'missing-delivery' ? [new AIMessage('')] : []);
  const graph = createOrchestratorGraph({
    models: { act: supervisor, answer: new Model([]), subagent: executor },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: enterOnce(supervisor),
  });
  let boundaries = 0;
  const options = { configurable: { thread_id: resume, registry, onDelegationComplete: () => { boundaries++; } } };
  await graph.updateState(options, { ...buildOrchestratorRunInput([new HumanMessage(request)]),
    runUserRequest: request, runSupervisorState: structuredClone(oldPlan) }, 'delegationBoundary');
  await graph.invoke(null, { ...options, interruptBefore: ['capability'] });
  const dispatched = await graph.getState(options);
  assert.deepEqual(dispatched.values.runSupervisorState, oldPlan);
  assert.deepEqual(dispatched.next, ['capability']);
  const output = await graph.invoke(null, resume === 'capability-unavailable'
    ? { configurable: { ...options.configurable, allowedCapabilityNames: [] } }
    : options);

  assert.deepEqual(output.runSupervisorState, oldPlan);
  assert.equal(output.runIterationCount, 1);
  assert.equal(output.runTerminalError, null);
  assert.equal(executor.seen.length, resume === 'missing-delivery' ? 1 : 0);
  assert.equal(boundaries, resume === 'missing-delivery' ? 1 : 0);
  assert.equal(supervisor.seen.length, 3);
  assert.deepEqual([...supervisor.toolNames.at(-1)!].sort(), supervisorTools);
  const response = supervisor.seen[2].find((message): message is ToolMessage => ToolMessage.isInstance(message)
    && message.name === 'delegate_capability');
  assert.ok(response);
  assert.equal(response.tool_call_id, 'once-failure');
  assert.equal(response.status, 'error');
  const record = readCapabilityExecutionRecord(response);
  assert.ok(record);
  assert.equal(record.kind, resume === 'missing-delivery' ? 'executed' : 'rejected');
  const submittedId = workItemId(dispatched.values.runId, 'submit');
  if (record.kind === 'executed') {
    assert.equal(record.execution.workItemId, submittedId);
    assert.deepEqual(record.result, { status: 'missing_deliverable', delivery: null });
  } else {
    assert.deepEqual(record, { kind: 'rejected', workItemId: submittedId, independent: true });
  }
  const reply = output.messages.at(-1);
  assert.equal(reply?.text, 'Could not verify this finding.');
  assert.deepEqual(readReplyDeliverables(reply), []);
});
