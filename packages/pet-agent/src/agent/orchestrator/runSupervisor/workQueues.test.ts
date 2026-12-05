import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { tool } from '@langchain/core/tools';
import { Command, MemorySaver, START, StateGraph, StateSchema } from '@langchain/langgraph';
import { z } from 'zod';
import { buildReviewSpec } from '../../../types/reviewSpec';
import { defineInstructionDocument } from '../../../types/capability';
import { queryAgentMessages, setAgentMessageMetadata } from '../../messages';
import { readCapabilityExecutionRecord, readCapabilityExecutions } from '../executionMessages';
import { readPendingInterrupt } from '../interrupt';
import { readReplyDeliverables } from '../replyDeliverables';
import { compileAgentRegistry } from '../registry';
import { ORCHESTRATOR_MAX_ITERATIONS } from '../runtime/constants';
import { createOrchestratorGraph } from '../runtime/graph';
import { buildOrchestratorRunInput } from '../state';
import { createRunSupervisorAgent } from './agent';
import { workItemId } from './controlContext';
import type { DelegateCapabilityArgs, IndependentWork } from './protocol';
import type { RunSupervisorRunner } from './runner';
import type { RunSupervisorState } from './state';
import { readCapabilityCall } from './testingExecution';

function call(name: string, args: Record<string, unknown>, id: string) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
}

function delegationRequest(messages: readonly BaseMessage[], callId: string) {
  const requests = messages.filter(AIMessage.isInstance).filter(message =>
    message.tool_calls?.some(call => call.id === callId && call.name === 'delegate_capability'));
  assert.equal(requests.length, 1, `expected a unique delegate_capability request for ${callId}`);
  return requests[0];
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
  constructor(private readonly replies: (AIMessage | ((messages: BaseMessage[]) => AIMessage))[]) { super({}); }
  _llmType() { return 'tested-supervisor'; }
  bindTools(tools: { name?: string }[]) {
    this.toolNames.push(tools.flatMap(({ name }) => name ? [name] : []));
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    this.seen.push(messages);
    const reply = this.replies.shift();
    assert.ok(reply, 'unexpected model call');
    const message = typeof reply === 'function' ? reply(messages) : reply;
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
const supervisorTools = ['adjust_plan', 'capability_details', 'delegate_capability', 'review_current', 'submit_work'];

function independentSelection(id: string, { capability, objective, briefing }: typeof work): DelegateCapabilityArgs {
  return { item: { id, capability, objective }, briefing };
}

function enterOnce(supervisor: Model): RunSupervisorRunner {
  const runner = createRunSupervisorAgent({ model: supervisor });
  return { invoke: (input, config) => runner.invoke(input.work === 'once' ? input
    : { ...input, work: 'once', mode: 'entry' }, config) };
}

for (const hint of ['plan', 'once'] as const) test(`The ${hint} hint allows a reply after preparing independent work without adopting the saved plan`, async () => {
  const registry = compileAgentRegistry({
    toolkits: [],
    capabilities: [{
      name: work.capability, description: 'Verification', uses: [],
      instructions: defineInstructionDocument({ content: 'Verify.' }),
    }],
  });
  const supervisor = new Model([call('submit_work', { source: 'independent', ...work }, 'prepare-only'), new AIMessage('Which finding should I verify?')]);
  const executor = new Model([]);
  const graph = createOrchestratorGraph({
    models: { act: supervisor, answer: new Model([]), subagent: executor },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: hint === 'once' ? enterOnce(supervisor) : undefined,
  });
  const options = { configurable: { thread_id: `once-prepare-only-${hint}`, registry } };
  await graph.updateState(options, { ...buildOrchestratorRunInput([new HumanMessage(request)]),
    runUserRequest: request, runSupervisorState: structuredClone(oldPlan) }, 'delegationBoundary');
  const output = await graph.invoke(null, options);

  const history = queryAgentMessages(output.messages);
  assert.deepEqual(submissionIds(history.supervisor(output.runId).select().messages), ['prepare-only', 'prepare-only']);
  assert.deepEqual(submissionIds(history.main().select().messages), []);
  assert.equal(output.messages.at(-1)?.text, 'Which finding should I verify?');
  assert.deepEqual(output.runSupervisorState, oldPlan);
  assert.equal(output.runPendingDelegation, null);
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
  const input = buildOrchestratorRunInput([new HumanMessage(request)]);
  const first = independentSelection(workItemId(input.runId, 'provider-submit'), work);
  const supervisor = new Model([
    call('submit_work', { source: 'independent', ...work }, 'provider-submit'),
    call('delegate_capability', first, 'plan-call'),
    call('delegate_capability', first, 'stale-work'),
    call('submit_work', { source: 'independent', ...followUp }, 'provider-submit'),
    messages => {
      const receipt = messages.filter(ToolMessage.isInstance).at(-1);
      assert.ok(receipt);
      assert.equal(receipt.name, 'submit_work');
      assert.notEqual(receipt.status, 'error');
      const { id, capability, objective, briefing } = JSON.parse(receipt.text) as IndependentWork;
      assert.deepEqual({ capability, objective, briefing }, followUp);
      return call('delegate_capability', { item: { id, capability, objective }, briefing }, 'once-call');
    },
    call('submit_work', { source: 'independent', ...work }, 'last-submit'),
    call('delegate_capability', independentSelection(workItemId(input.runId, 'last-submit'), work), 'over-budget'),
    new AIMessage('Two verifications completed.'),
  ]);
  const executor = new Model([new AIMessage('First verification.'), new AIMessage('Second verification.')]);
  const runner = createRunSupervisorAgent({ model: supervisor });
  const turns: string[] = [];
  const onceReturns: Array<{ modelIndex: number; progressId: string }> = [];
  const graph = createOrchestratorGraph({
    models: { act: supervisor, answer: new Model([]), subagent: executor }, checkpoint: new MemorySaver(),
    runSupervisorRunner: { invoke: (input, config) => {
      turns.push(input.work);
      if (input.work === 'once') {
        assert.deepEqual(input.state, oldPlan);
        assert.ok(input.messages.every(message => !message.id?.startsWith('supervisor-progress:')));
        onceReturns.push({
          modelIndex: supervisor.seen.length, progressId: `supervisor-progress:${input.runId}:${input.inputId}`,
        });
      }
      return runner.invoke(input, config);
    } },
  });
  const options = { configurable: { thread_id: 'shared-work-budget', registry } };
  await graph.updateState(options, { ...input,
    runIterationCount: ORCHESTRATOR_MAX_ITERATIONS - 2, runUserRequest: request,
    runSupervisorState: structuredClone(oldPlan) }, 'delegationBoundary');
  const output = await graph.invoke(null, options);

  assert.deepEqual(turns, ['plan', 'once', 'once']);
  assert.deepEqual(output.runSupervisorState, oldPlan);
  assert.equal(output.runPendingDelegation, null);
  assert.equal(output.runIterationCount, ORCHESTRATOR_MAX_ITERATIONS);
  assert.equal(executor.seen.length, 2);
  const executions = readCapabilityExecutions(output.messages);
  assert.equal(executions.length, 2);
  assert.notEqual(executions[0].execution.workItemId, executions[1].execution.workItemId);
  for (const [index, { modelIndex, progressId }] of onceReturns.entries()) {
    const modelInput = supervisor.seen[modelIndex];
    const receipt = modelInput.find(message => ToolMessage.isInstance(message)
      && message.tool_call_id === executions[index].call.id);
    assert.ok(ToolMessage.isInstance(receipt));
    assert.equal(receipt.status, 'success');
    assert.ok(modelInput.every(message => message.id !== progressId), 'a parked plan does not supply a Once progress frame');
  }
  assert.ok(output.messages.every(message => !message.id?.startsWith('supervisor-progress:')));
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
  const firstReturn = onceReturns[0].modelIndex;
  assert.deepEqual(submissionIds(supervisor.seen[firstReturn]), [firstId, firstId]);
  const previousSubmission = supervisor.seen[firstReturn].find(message => ToolMessage.isInstance(message)
    && message.tool_call_id === firstId);
  assert.ok(ToolMessage.isInstance(previousSubmission));
  assert.notEqual(previousSubmission.status, 'error');
  assert.equal(JSON.parse(previousSubmission.text).id, executions[0].execution.workItemId);
  const stale = supervisor.seen[firstReturn + 1].find(message => ToolMessage.isInstance(message) && message.tool_call_id === 'stale-work');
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

const verificationRegistry = compileAgentRegistry({ toolkits: [], capabilities: [{
  name: work.capability, description: 'Verification', uses: [],
  instructions: defineInstructionDocument({ content: 'Verify evidence.' }),
}] });

for (const { outcome, reply } of [
  { outcome: 'execute a plan', reply: 'Both verifications are complete.' },
  { outcome: 'prepare a plan and ask for clarification', reply: 'Which source should I use for the follow-up?' },
  { outcome: 'keep an unfinished plan parked', reply: 'Both independent findings were verified. The old plan is still pending.' },
] as const) test(`Supervisor can start from Plan, execute independent work, and ${outcome}`, async () => {
  const plannedTask = { capability: work.capability, objective: 'Verify the follow-up under a tracked plan.' };
  const independentFollowUp = { ...work, objective: 'Check the independent follow-up.', briefing: 'Verify the source separately.' };
  const parkedTask = oldPlan.plan.find(item => item.status === 'pending')!;
  const revision = { reason: 'Narrow the follow-up scope.', currentTask: 'keep' };
  const parkedPlan = outcome === 'keep an unfinished plan parked';
  const executePlan = outcome === 'execute a plan';
  const input = buildOrchestratorRunInput([new HumanMessage(request)]);
  const supervisor = new Model([
    call('submit_work', { source: 'independent', ...work, tasks: [plannedTask] }, 'submit-finding'),
    call('delegate_capability', independentSelection(workItemId(input.runId, 'submit-finding'), work), 'execute-finding'),
    ...(parkedPlan ? [
      call('adjust_plan', { tasks: [plannedTask], ...revision }, 'revise-parked-plan'),
    ] : []),
    call('submit_work', { source: 'plan', tasks: [plannedTask], ...work }, 'submit-follow-up'),
    ...(executePlan ? [
      call('delegate_capability', {
        item: { ...plannedTask, id: workItemId(input.runId, 'submit-follow-up') },
        briefing: 'Check the follow-up.',
      }, 'execute-follow-up'),
      call('review_current', { completed: true, reason: 'The follow-up was verified.' }, 'accept-follow-up'),
    ] : []),
    ...(parkedPlan ? [
      call('delegate_capability', {
        item: { id: parkedTask.id, capability: parkedTask.capability, objective: parkedTask.objective },
        briefing: 'Resume the saved plan.',
      }, 'delegate-parked-task'),
      call('submit_work', { source: 'independent', ...independentFollowUp }, 'submit-independent-follow-up'),
      call('submit_work', { source: 'independent', ...work, revision }, 'independent-with-revision'),
      call('delegate_capability', independentSelection(workItemId(input.runId, 'submit-independent-follow-up'), independentFollowUp),
        'execute-independent-follow-up'),
    ] : []),
    new AIMessage(reply),
  ]);
  const executor = new Model([
    new AIMessage('Finding verified.'),
    ...(executePlan || parkedPlan ? [new AIMessage('Follow-up verified.')] : []),
  ]);
  const runner = createRunSupervisorAgent({ model: supervisor });
  const turns: string[] = [];
  const graph = createOrchestratorGraph({
    models: { act: supervisor, answer: new Model([]), subagent: executor },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: { invoke: (input, config) => {
      turns.push(input.work);
      return runner.invoke(input, config);
    } },
  });
  const options = { configurable: { thread_id: outcome, registry: verificationRegistry } };
  const savedPlan: RunSupervisorState = parkedPlan ? structuredClone(oldPlan) : {
    runId: 'completed-run', goal: 'Earlier goal',
    plan: [{ ...plannedTask, id: 'completed-work', status: 'completed' }],
  };
  await graph.updateState(options, {
    ...input, runUserRequest: request,
    runSupervisorState: savedPlan,
  }, 'delegationBoundary');
  const output = await graph.invoke(null, options);

  assert.deepEqual(turns, executePlan ? ['plan', 'once', 'plan'] : parkedPlan ? ['plan', 'once', 'once'] : ['plan', 'once']);
  const executions = readCapabilityExecutions(output.messages).map(({ call, execution }) => [
    call.id, execution.independent ? 'independent' : 'plan', execution.workItemId,
  ]);
  const finding = ['execute-finding', 'independent', workItemId(output.runId, 'submit-finding')];
  const followUp = ['execute-follow-up', 'plan', workItemId(output.runId, 'submit-follow-up')];
  const independent = ['execute-independent-follow-up', 'independent', workItemId(output.runId, 'submit-independent-follow-up')];
  assert.deepEqual(executions, executePlan ? [finding, followUp] : parkedPlan ? [finding, independent] : [finding]);
  const receipt = output.messages.find(message => ToolMessage.isInstance(message)
    && message.tool_call_id === 'submit-follow-up');
  assert.ok(ToolMessage.isInstance(receipt));
  if (parkedPlan) {
    assert.equal(receipt.status, 'error');
    for (const [callId, name] of [
      ['revise-parked-plan', 'adjust_plan'], ['delegate-parked-task', 'delegate_capability'],
      ['independent-with-revision', 'submit_work'],
    ]) {
      const refused = output.messages.find(message => ToolMessage.isInstance(message) && message.tool_call_id === callId);
      assert.ok(ToolMessage.isInstance(refused));
      assert.equal(refused.name, name);
      assert.equal(refused.status, 'error');
      if (callId === 'independent-with-revision') assert.match(refused.text, /revision/i);
    }
    assert.deepEqual(output.runSupervisorState, oldPlan);
  } else {
    assert.notEqual(receipt.status, 'error');
    assert.deepEqual(output.runSupervisorState, {
      runId: output.runId, goal: request,
      plan: [{ ...plannedTask, id: workItemId(output.runId, 'submit-follow-up'),
        status: executePlan ? 'completed' : 'pending' }],
    });
  }
  assert.equal(output.messages.at(-1)?.text, reply);
});

test('accepting and revising a plan keeps the separately submitted work with the same capability and objective', async () => {
  const first = { capability: work.capability, objective: 'Validate the source records.' };
  const remaining = { capability: work.capability, objective: work.objective };
  const adjustedGoal = 'Verify the finding using the validated source records.';
  const input = buildOrchestratorRunInput([new HumanMessage(request)]);
  const independentSelectionId = workItemId(input.runId, 'submit-independent');
  const supervisor = new Model([
    call('submit_work', { source: 'plan', tasks: [first, remaining] }, 'submit-plan'),
    call('delegate_capability', {
      item: { ...first, id: workItemId(input.runId, 'submit-plan') },
      briefing: 'Validate the original sources.',
    }, 'execute-plan'),
    call('submit_work', { source: 'independent', ...work }, 'submit-independent'),
    call('review_current', { completed: true, reason: 'The returned sources were validated.' }, 'accept-first'),
    call('adjust_plan', { tasks: [remaining],
      currentTask: 'keep', adjustedGoal, reason: 'Verified the source records.',
    }, 'revise-follow-up'),
    call('delegate_capability', {
      item: { ...remaining, id: workItemId(input.runId, 'submit-plan', 1) },
      briefing: 'Use the plan briefing.',
    }, 'plan-while-independent-pending'),
    call('delegate_capability', independentSelection(independentSelectionId, { ...work, briefing: 'Use the plan briefing.' }),
      'different-briefing'),
    call('delegate_capability', independentSelection(independentSelectionId, work), 'execute-independent'),
    new AIMessage('The independent finding is verified.'),
  ]);
  const executor = new Model([new AIMessage('Source records verified.'), new AIMessage('Independent finding verified.')]);
  const graph = createOrchestratorGraph({
    models: {
      act: supervisor, answer: new Model([call('plan_request', { goal: request }, 'entry-plan')]), subagent: executor,
    },
    checkpoint: new MemorySaver(),
  });
  const output = await graph.invoke(input, {
    configurable: { thread_id: 'same-objective-different-work', registry: verificationRegistry },
  });

  const firstId = workItemId(output.runId, 'submit-plan');
  const remainingId = workItemId(output.runId, 'submit-plan', 1);
  const independentId = workItemId(output.runId, 'submit-independent');
  assert.deepEqual(output.runSupervisorState, {
    runId: output.runId, goal: request, adjustedGoal,
    plan: [
      { ...first, id: firstId, status: 'completed' },
      { ...remaining, id: remainingId, status: 'pending' },
    ],
  });
  const confirmation = output.messages.find(message => ToolMessage.isInstance(message) && message.tool_call_id === 'revise-follow-up');
  assert.ok(ToolMessage.isInstance(confirmation));
  assert.equal(confirmation.name, 'adjust_plan');
  assert.deepEqual(JSON.parse(confirmation.text), { plan: output.runSupervisorState });
  const executions = readCapabilityExecutions(output.messages);
  assert.equal(executions.length, 2);
  const [planned, independent] = executions;
  assert.equal(planned.call.id, 'execute-plan');
  assert.equal(planned.execution.workItemId, firstId);
  assert.equal(independent.call.id, 'execute-independent');
  assert.deepEqual(independent.call.args, independentSelection(independentId, work));
  assert.equal(independent.execution.independent, true);
  assert.equal(independent.execution.workItemId, independentId);
  const beforeIndependent = supervisor.seen.at(-2)!;
  for (const callId of ['plan-while-independent-pending', 'different-briefing']) {
    const rejected = beforeIndependent.find(message => ToolMessage.isInstance(message) && message.tool_call_id === callId);
    assert.ok(ToolMessage.isInstance(rejected));
    assert.equal(rejected.status, 'error');
  }
  assert.equal(executor.seen.length, 2);
  assert.equal(output.messages.at(-1)?.text, 'The independent finding is verified.');
});

for (const decision of ['approve', 'reject', 'cancel'] as const) test(`Once: delegates the latest prepared work and settles approval with ${decision}`, async () => {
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
  const earlierDraft = { ...work, briefing: 'Check the preliminary notes before the final instructions are known.' };
  const input = buildOrchestratorRunInput([new HumanMessage(request)]);
  const submittedId = workItemId(input.runId, 'submit-identical-revision');
  const selected = independentSelection(submittedId, work);
  const dispatch = call('delegate_capability', selected, 'native-once');
  const preparation = [
    call('delegate_capability', independentSelection('unsubmitted', work), 'before-submit'),
    call('submit_work', { source: 'independent', ...earlierDraft }, 'submit-draft'),
    call('submit_work', { source: 'independent', ...work }, 'submit-revision'),
    call('submit_work', { source: 'independent', ...work }, 'submit-identical-revision'),
    call('submit_work', { source: 'independent', ...work, capability: 'unlisted' }, 'unavailable-work'),
    call('delegate_capability', {}, 'empty-args'),
    call('delegate_capability', { ...selected, item: { ...selected.item, capability: 'inspection' } }, 'wrong-capability'),
    call('delegate_capability', { ...selected, item: { ...selected.item, objective: 'Use another objective.' } }, 'wrong-objective'),
    call('delegate_capability', { ...selected, goal: oldPlan.adjustedGoal }, 'model-provided-goal'),
    call('delegate_capability', { ...selected, origin: { source: 'plan' } }, 'model-provided-origin'),
    call('delegate_capability', { ...selected, briefing: earlierDraft.briefing }, 'wrong-briefing'),
    call('delegate_capability', independentSelection(workItemId(input.runId, 'submit-revision'), work), 'old-identical-id'),
    call('delegate_capability', independentSelection(workItemId(input.runId, 'submit-draft'), earlierDraft), 'delegate-old-draft'),
    dispatch,
  ];
  const supervisor = new Model([...preparation, ...(approve ? [new AIMessage('Verified once.')] : [])]);
  const executor = new Model([call('verify_finding', {}, 'inner-check'), ...(approve ? [new AIMessage('Evidence verified.')] : [])]);
  const entry = new Model([]);
  const config = {
    models: { act: supervisor, answer: entry, subagent: executor },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: enterOnce(supervisor),
  };
  const graph = createOrchestratorGraph(config);
  const opts = { recursionLimit: 40, configurable: { thread_id: `once-${decision}`, registry, onDelegationComplete: () => { boundaries++; },
    reviewCapabilities: { humanReview: true, sessionAuthorization: false },
    globalReviewPolicy: { mode: 'require_authorization' } } };
  // Exercise the real Root graph and production Supervisor node without
  // registering an Entry Once tool, which belongs to the next PR.
  const seed = await graph.updateState(opts, { ...input,
    runIterationCount: ORCHESTRATOR_MAX_ITERATIONS - 1,
    runUserRequest: request, runSupervisorState: structuredClone(oldPlan) }, 'delegationBoundary');
  await graph.invoke(null, { ...opts, configurable: { ...opts.configurable, ...seed.configurable } });
  const paused = await graph.getState(opts);
  assert.deepEqual(paused.values.runSupervisorState, oldPlan);
  assert.equal('independentWork' in paused.values, false);
  assert.deepEqual(paused.values.runPendingDelegation, {
    runId: input.runId, taskId: input.taskId, toolCallId: 'native-once', goal: request, origin: { source: 'independent' },
  });
  assert.deepEqual(delegationRequest(paused.values.messages, 'native-once').tool_calls, dispatch.tool_calls);
  const pausedHistory = queryAgentMessages(paused.values.messages);
  assert.deepEqual(submissionIds(pausedHistory.main().select().messages), []);
  assert.deepEqual(submissionIds(pausedHistory.supervisor(paused.values.runId).select().messages), [
    'submit-draft', 'submit-draft', 'submit-revision', 'submit-revision',
    'submit-identical-revision', 'submit-identical-revision', 'unavailable-work', 'unavailable-work',
  ]);
  assert.equal(executions, 0);
  assert.equal(boundaries, 0);
  assert.equal(supervisor.seen.length, preparation.length);
  assert.deepEqual([...supervisor.toolNames[0]].sort(), supervisorTools);
  const beforeDispatch = supervisor.seen.at(-1)!;
  const acceptedSubmissions = [
    ['submit-draft', earlierDraft], ['submit-revision', work], ['submit-identical-revision', work],
  ] as const;
  for (const [callId, submitted] of acceptedSubmissions) {
    const receipt = beforeDispatch.find(message => ToolMessage.isInstance(message) && message.tool_call_id === callId);
    assert.ok(ToolMessage.isInstance(receipt));
    assert.notEqual(receipt.status, 'error');
    assert.deepEqual(JSON.parse(receipt.text), { id: workItemId(paused.values.runId, callId), ...submitted });
  }
  const invalidCalls = beforeDispatch.filter((message): message is ToolMessage => ToolMessage.isInstance(message) && message.status === 'error');
  assert.deepEqual(invalidCalls.map(message => message.tool_call_id),
    ['before-submit', 'unavailable-work', 'empty-args', 'wrong-capability', 'wrong-objective', 'model-provided-goal', 'model-provided-origin',
      'wrong-briefing', 'old-identical-id', 'delegate-old-draft']);
  const pending = readCapabilityCall(paused.values);
  const [native] = dispatch.tool_calls!;
  assert.equal(pending.id, native.id);
  assert.equal(pending.task, selected.item.objective);
  assert.equal(pending.capability, selected.item.capability);
  assert.equal(pending.briefing, selected.briefing);
  assert.equal(pending.workItemId, submittedId);
  assert.notEqual(pending.workItemId, pending.id);
  assert.equal(executor.seen.length, 1);
  assert.ok(executor.seen[0].some(m => m.text.includes(request) && !m.text.includes(oldPlan.adjustedGoal!)));
  assert.ok(executor.seen[0].some(m => m.text.includes(work.briefing)));
  assert.ok(executor.seen[0].every(m => !m.text.includes(earlierDraft.briefing)));

  const review = readPendingInterrupt(paused);
  assert.ok(review);
  const output = await createOrchestratorGraph(config).invoke(new Command({
    resume: { [review.interruptId]: decision === 'cancel' ? { action: 'cancel' }
      : { decisions: [{ reviewId: 'tool-review:verify_finding:inner-check', selectedOptionId: decision }] } },
  }), opts);
  assert.equal(executions, approve ? 1 : 0);
  assert.equal(boundaries, approve ? 1 : 0);
  assert.deepEqual(output.runSupervisorState, oldPlan);
  assert.equal(output.runPendingDelegation, null);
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
  assert.deepEqual(result.call.args, selected);
  assert.equal(result.result.reviewDecision, approve ? undefined : decision);
  const settledReceipt = output.messages.find(message => ToolMessage.isInstance(message) && message.tool_call_id === pending.id);
  assert.ok(ToolMessage.isInstance(settledReceipt));
  const settledRecord = { kind: 'executed', execution: result.execution, result: result.result, goal: request };
  assert.deepEqual(readCapabilityExecutionRecord(settledReceipt), settledRecord);
  if (approve) {
    assert.equal(supervisor.seen.length, preparation.length + 1);
    assert.deepEqual([...supervisor.toolNames.at(-1)!].sort(), supervisorTools);
    const replyInput = supervisor.seen.at(-1)!;
    const replayed = delegationRequest(replyInput, pending.id);
    assert.equal(replayed.id, delegationRequest(output.messages, pending.id).id);
    assert.deepEqual(replayed.tool_calls, dispatch.tool_calls);
    assert.deepEqual(delegationRequest(replyInput, 'empty-args').tool_calls,
      call('delegate_capability', {}, 'empty-args').tool_calls);
    const malformed = replyInput.find(message => ToolMessage.isInstance(message) && message.tool_call_id === 'empty-args');
    assert.ok(ToolMessage.isInstance(malformed));
    assert.equal(malformed.status, 'error');
    const receipt = replyInput.find(message => ToolMessage.isInstance(message)
      && message.tool_call_id === pending.id);
    assert.ok(ToolMessage.isInstance(receipt));
    assert.equal(receipt.status, 'success');
    assert.deepEqual(readCapabilityExecutionRecord(receipt), settledRecord);
    assert.equal(output.messages.at(-1)?.text, 'Verified once.');
    assert.deepEqual(readReplyDeliverables(output.messages.at(-1)), deliverables);
  } else {
    assert.equal(supervisor.seen.length, preparation.length);
    assert.deepEqual(readReplyDeliverables(output.messages.at(-1)), []);
  }
});

test('a legacy accepted Once call resumes approval and replays in the public schema', async () => {
  let executions = 0;
  const verify = tool(() => { executions += 1; return 'Verified.'; }, {
    name: 'verify_finding', description: 'Verify finding', schema: z.object({}),
  });
  const registry = compileAgentRegistry({
    toolkits: [{
      name: 'reviewed', description: 'Reviewed work',
      tools: [{ tool: verify, review: { request: () => buildReviewSpec({
        view: { kind: 'plain', body: 'Verify this finding?' },
        options: [
          { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
          { id: 'reject', label: 'Reject', decision: { type: 'reject' } },
        ],
      }) } }],
    }],
    capabilities: [{
      name: work.capability, description: 'Verification', uses: ['reviewed'],
      instructions: defineInstructionDocument({ content: 'Verify.' }),
    }],
  });
  const { runPendingDelegation: _notInLegacyState, ...input } = buildOrchestratorRunInput([new HumanMessage(request)]);
  const nativeId = 'legacy-once';
  const publicWork = independentSelection(workItemId(input.runId, 'legacy-submit'), work);
  const legacyWork = { ...publicWork, goal: request, origin: { source: 'independent' } };
  const legacyCall = setAgentMessageMetadata(call('delegate_capability', legacyWork, nativeId), {
    source: 'supervisor', runId: input.runId, taskId: input.taskId,
  });
  // The previous Supervisor passed the entire accepted work in the native call.
  const legacyHandoff = new StateGraph(new StateSchema({}))
    .addNode('legacyHandoff', () => new Command({ graph: Command.PARENT, goto: 'capability', update: { messages: [legacyCall] } }))
    .addEdge(START, 'legacyHandoff')
    .compile();
  const supervisor = new Model([new AIMessage('Verified after reloading.')]);
  const executor = new Model([call('verify_finding', {}, 'legacy-check'), new AIMessage('Evidence verified.')]);
  const config = {
    models: { act: supervisor, answer: new Model([]), subagent: executor },
    checkpoint: new MemorySaver(),
  };
  const graph = createOrchestratorGraph({ ...config, runSupervisorRunner: { async invoke(_input, options) {
    await legacyHandoff.invoke({}, options);
    throw new Error('Expected the legacy native handoff.');
  } } });
  const options = { configurable: { thread_id: 'once-legacy-approval', registry,
    reviewCapabilities: { humanReview: true, sessionAuthorization: false },
    globalReviewPolicy: { mode: 'require_authorization' } } };
  await graph.updateState(options, { ...input, runUserRequest: request, runSupervisorState: structuredClone(oldPlan) }, 'delegationBoundary');
  await graph.invoke(null, options);
  const paused = await graph.getState(options);
  assert.equal(paused.values.runPendingDelegation ?? null, null);
  assert.equal(executions, 0);
  const review = readPendingInterrupt(paused);
  assert.ok(review);
  const before = delegationRequest(paused.values.messages, nativeId);
  assert.deepEqual(before.tool_calls?.[0]?.args, legacyWork);

  const output = await createOrchestratorGraph(config).invoke(new Command({
    resume: { [review.interruptId]: { decisions: [{ reviewId: 'tool-review:verify_finding:legacy-check', selectedOptionId: 'approve' }] } },
  }), options);
  assert.equal(executions, 1);
  assert.equal(output.runPendingDelegation, null);
  assert.deepEqual(output.runSupervisorState, oldPlan);
  assert.equal(output.messages.at(-1)?.text, 'Verified after reloading.');
  const canonical = delegationRequest(output.messages, nativeId);
  assert.deepEqual(canonical.toDict(), before.toDict());
  const replayed = delegationRequest(supervisor.seen[0], nativeId);
  assert.equal(replayed.id, canonical.id);
  assert.deepEqual(replayed.tool_calls?.[0]?.args, publicWork);
  const executionsRecorded = readCapabilityExecutions(output.messages);
  assert.equal(executionsRecorded.length, 1);
  const [execution] = executionsRecorded;
  assert.equal(execution.call.id, nativeId);
  assert.equal(execution.goal, request);
  assert.equal(execution.execution.independent, true);
  assert.equal(execution.execution.workItemId, publicWork.item.id);
});

for (const resume of ['missing-delivery', 'capability-unavailable'] as const) test(`Once: ${resume} preserves the old plan and returns a paired failure`, async () => {
  const registry = compileAgentRegistry({
    toolkits: [],
    capabilities: [{
      name: 'verification', description: 'Verification', uses: [],
      instructions: defineInstructionDocument({ content: 'Verify.' }),
    }],
  });
  const input = buildOrchestratorRunInput([new HumanMessage(request)]);
  const submittedId = workItemId(input.runId, 'submit');
  const selected = independentSelection(submittedId, work);
  const dispatch = call('delegate_capability', selected, 'once-failure');
  const reasoning = { type: 'reasoning' as const, reasoning: 'Check the exact finding.' };
  const [native] = dispatch.tool_calls!;
  const providerDispatch = new AIMessage({
    ...dispatch,
    content: [reasoning, { ...native, type: 'tool_call' }],
    response_metadata: { output_version: 'v1' },
  });
  const supervisor = new Model([
    call('submit_work', { source: 'independent', ...work }, 'submit'),
    providerDispatch,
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
  await graph.updateState(options, { ...input,
    runUserRequest: request, runSupervisorState: structuredClone(oldPlan) }, 'delegationBoundary');
  await graph.invoke(null, { ...options, interruptBefore: ['capability'] });
  const dispatched = await graph.getState(options);
  assert.deepEqual(dispatched.values.runSupervisorState, oldPlan);
  assert.deepEqual(dispatched.values.runPendingDelegation, {
    runId: input.runId, taskId: input.taskId, toolCallId: 'once-failure', goal: request, origin: { source: 'independent' },
  });
  assert.deepEqual(delegationRequest(dispatched.values.messages, 'once-failure').tool_calls, dispatch.tool_calls);
  assert.deepEqual(dispatched.next, ['capability']);
  const output = await graph.invoke(null, resume === 'capability-unavailable'
    ? { configurable: { ...options.configurable, allowedCapabilityNames: [] } }
    : options);

  assert.deepEqual(output.runSupervisorState, oldPlan);
  assert.equal(output.runPendingDelegation, null);
  assert.equal(output.runIterationCount, 1);
  assert.equal(output.runTerminalError, null);
  assert.equal(executor.seen.length, resume === 'missing-delivery' ? 1 : 0);
  assert.equal(boundaries, resume === 'missing-delivery' ? 1 : 0);
  assert.equal(supervisor.seen.length, 3);
  assert.deepEqual([...supervisor.toolNames.at(-1)!].sort(), supervisorTools);
  const replyInput = supervisor.seen[2];
  const canonical = delegationRequest(output.messages, 'once-failure');
  const replayed = delegationRequest(replyInput, 'once-failure');
  assert.equal(replayed.id, canonical.id);
  assert.deepEqual(replayed.tool_calls, dispatch.tool_calls);
  assert.deepEqual(replayed.contentBlocks, [reasoning, { ...native, type: 'tool_call' }]);
  const serialized = replayed.toJSON();
  assert.equal(serialized.type, 'constructor');
  assert.deepEqual(serialized.kwargs.tool_calls, dispatch.tool_calls);
  assert.deepEqual(canonical.tool_calls?.[0]?.args, selected);
  const response = replyInput.find((message): message is ToolMessage => ToolMessage.isInstance(message)
    && message.tool_call_id === 'once-failure');
  assert.ok(response);
  const canonicalResponse = output.messages.find((message: BaseMessage) => ToolMessage.isInstance(message)
    && message.tool_call_id === response.tool_call_id);
  assert.ok(ToolMessage.isInstance(canonicalResponse));
  assert.deepEqual(response.toDict(), canonicalResponse.toDict());
  assert.equal(response.status, 'error');
  const record = readCapabilityExecutionRecord(response);
  assert.ok(record);
  assert.equal(record.goal, request);
  assert.equal(record.kind, resume === 'missing-delivery' ? 'executed' : 'rejected');
  if (record.kind === 'executed') {
    assert.equal(record.execution.workItemId, submittedId);
    assert.deepEqual(record.result, { status: 'missing_deliverable', delivery: null });
  } else {
    assert.deepEqual(record, { kind: 'rejected', workItemId: submittedId, independent: true, goal: request });
  }
  const reply = output.messages.at(-1);
  assert.equal(reply?.text, 'Could not verify this finding.');
  assert.deepEqual(readReplyDeliverables(reply), []);
});
