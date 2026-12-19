import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { tool } from '@langchain/core/tools';
import { Command, MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { buildReviewSpec } from '../../../types/reviewSpec';
import { defineInstructionDocument } from '../../../types/capability';
import { queryAgentMessages } from '../../messages';
import { isDelegationBriefingMessage, materializeDelegation } from '../delegation';
import { readCapabilityExecutionRecord, readCapabilityExecutions } from '../executionMessages';
import { readPendingInterrupt } from '../interrupt';
import { readReplyDeliverables } from '../replyDeliverables';
import { compileAgentRegistry } from '../registry';
import { ORCHESTRATOR_MAX_ITERATIONS } from '../runtime/constants';
import { createOrchestratorGraph } from '../runtime/graph';
import { buildOrchestratorRunInput } from '../state';
import { createRunSupervisorAgent } from './agent';
import { workItemId } from './controlContext';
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
};
const briefing = '  # Evidence to verify\n\nKeep the source format.\nReturn a single verified attachment.  ';
const request = 'Verify only the current finding.';
const supervisorTools = ['adjust_plan', 'capability_details', 'delegate_capability', 'review_current', 'submit_work'];

function expectedDelegation(id: string, briefing: string) {
  return { item: { id, ...work }, briefing };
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
  });
  const options = { configurable: { thread_id: `once-prepare-only-${hint}`, registry } };
  await graph.updateState(options, { ...buildOrchestratorRunInput([new HumanMessage(request)]),
    runUserRequest: request, runEntryWork: hint, runSupervisorState: structuredClone(oldPlan) }, 'delegationBoundary');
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
  const followUp = { capability: work.capability, objective: 'Verify the follow-up.' };
  const followUpBriefing = { briefing: 'Check the second finding.' };
  const input = buildOrchestratorRunInput([new HumanMessage(request)]);
  const supervisor = new Model([
    call('submit_work', { source: 'independent', ...work }, 'provider-submit'),
    call('delegate_capability', {}, 'plan-call'),
    call('delegate_capability', {}, 'stale-work'),
    call('submit_work', { source: 'independent', ...followUp }, 'provider-submit'),
    call('delegate_capability', followUpBriefing, 'once-call'),
    call('submit_work', { source: 'independent', ...work }, 'last-submit'),
    call('delegate_capability', {}, 'over-budget'),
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
    call.id, call.args, execution.workItemId, execution.task, execution.briefing, execution.independent,
  ]), [
    ['plan-call', {}, workItemId(output.runId, firstId), work.objective, '', true],
    ['once-call', followUpBriefing, workItemId(output.runId, secondId), followUp.objective, followUpBriefing.briefing, true],
  ]);
  assert.deepEqual(executor.seen.map(messages => messages.find(isDelegationBriefingMessage)?.text), [
    materializeDelegation({ userRequest: request, task: work.objective, briefing: '' }).text,
    materializeDelegation({ userRequest: request, task: followUp.objective, briefing: followUpBriefing.briefing }).text,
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
  const independentFollowUp = { ...work, objective: 'Check the independent follow-up.' };
  const independentFollowUpBriefing = { briefing: 'Verify the source separately.' };
  const revision = { reason: 'Narrow the follow-up scope.', currentTask: 'keep' };
  const parkedPlan = outcome === 'keep an unfinished plan parked';
  const executePlan = outcome === 'execute a plan';
  const input = buildOrchestratorRunInput([new HumanMessage(request)]);
  const supervisor = new Model([
    call('submit_work', { source: 'independent', ...work, tasks: [plannedTask] }, 'submit-finding'),
    call('delegate_capability', { briefing }, 'execute-finding'),
    ...(parkedPlan ? [
      call('adjust_plan', { tasks: [plannedTask], ...revision }, 'revise-parked-plan'),
    ] : []),
    call('submit_work', { source: 'plan', tasks: [plannedTask], ...work }, 'submit-follow-up'),
    ...(executePlan ? [
      call('delegate_capability', {}, 'execute-follow-up'),
      call('review_current', { completed: true, reason: 'The follow-up was verified.' }, 'accept-follow-up'),
    ] : []),
    ...(parkedPlan ? [
      call('delegate_capability', { briefing: 'Resume the saved plan.' }, 'delegate-parked-task'),
      call('submit_work', { source: 'independent', ...independentFollowUp }, 'submit-independent-follow-up'),
      call('submit_work', { source: 'independent', ...work, revision }, 'independent-with-revision'),
      call('delegate_capability', independentFollowUpBriefing, 'execute-independent-follow-up'),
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
    call.id, execution.independent ? 'independent' : 'plan', execution.workItemId, execution.briefing, call.args,
  ]);
  const finding = ['execute-finding', 'independent', workItemId(output.runId, 'submit-finding'), briefing, { briefing }];
  const followUp = ['execute-follow-up', 'plan', workItemId(output.runId, 'submit-follow-up'), '', {}];
  const independent = ['execute-independent-follow-up', 'independent', workItemId(output.runId, 'submit-independent-follow-up'),
    independentFollowUpBriefing.briefing, independentFollowUpBriefing];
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

test('Once can revise its new plan and resume it after an independent check without mixing evidence', async () => {
  const revision = { ...work, objective: 'Verify the corrected finding.' };
  const supervisor = new Model([
    call('submit_work', { source: 'plan', tasks: [work] }, 'plan'),
    call('delegate_capability', {}, 'initial'),
    call('adjust_plan', { tasks: [revision], currentTask: 'replace', reason: 'The finding changed.' }, 'revise'),
    call('submit_work', { source: 'independent', ...revision }, 'independent'),
    call('delegate_capability', {}, 'check'),
    call('review_current', { completed: false, reason: 'The revised item still needs verification.' }, 'keep-pending'),
    call('delegate_capability', {}, 'recheck'),
    call('review_current', { completed: true, reason: 'The revised item returned.' }, 'accept'),
    new AIMessage('Verified.'),
  ]);
  const runner = createRunSupervisorAgent({ model: supervisor });
  const turns: string[] = [];
  const graph = createOrchestratorGraph({
    models: {
      act: supervisor, answer: new Model([call('delegate_once', { objective: request }, 'route')]),
      subagent: new Model([new AIMessage('Correction needed.'), new AIMessage('Independent check.'), new AIMessage('Verified.')]),
    },
    checkpoint: new MemorySaver(),
    runSupervisorRunner: { invoke(input, config) {
      turns.push(`${input.mode}/${input.work}`);
      return runner.invoke(input, config);
    } },
  });
  const output = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(request)]), {
    configurable: { thread_id: 'once-plan-resume', registry: verificationRegistry },
  });
  assert.equal(output.runEntryWork, 'once');
  assert.deepEqual(turns, ['entry/once', 'boundary/plan', 'boundary/plan', 'boundary/plan']);
  assert.deepEqual(output.messages.filter(ToolMessage.isInstance).filter(message => message.status === 'error'), []);
  const kept = output.messages.find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'keep-pending');
  assert.ok(ToolMessage.isInstance(kept));
  assert.equal(JSON.parse(kept.text).plan.plan.at(-1).status, 'pending');
  const initial = workItemId(output.runId, 'plan');
  const revised = workItemId(output.runId, 'revise');
  assert.deepEqual(readCapabilityExecutions(output.messages).map(({ source, execution }) => [source, execution.workItemId]), [
    ['plan', initial], ['independent', workItemId(output.runId, 'independent')], ['plan', revised],
  ]);
  assert.deepEqual(output.runSupervisorState, { runId: output.runId, goal: request, plan: [
    { ...work, id: initial, status: 'superseded' }, { ...revision, id: revised, status: 'completed' },
  ] });
});

test('accepting and revising a plan keeps the separately submitted work with the same capability and objective', async () => {
  const first = { capability: work.capability, objective: 'Validate the source records.' };
  const remaining = { capability: work.capability, objective: work.objective };
  const adjustedGoal = 'Verify the finding using the validated source records.';
  const input = buildOrchestratorRunInput([new HumanMessage(request)]);
  const planBriefing = { briefing: 'Validate the original sources.' };
  const independentBriefing = { briefing: 'Verify the finding separately from the planned sources.' };
  const supervisor = new Model([
    call('submit_work', { source: 'plan', tasks: [first, remaining] }, 'submit-plan'),
    call('delegate_capability', planBriefing, 'execute-plan'),
    call('submit_work', { source: 'independent', ...work }, 'submit-independent'),
    call('review_current', { completed: true, reason: 'The returned sources were validated.' }, 'accept-first'),
    call('adjust_plan', { tasks: [remaining],
      currentTask: 'keep', adjustedGoal, reason: 'Verified the source records.',
    }, 'revise-follow-up'),
    call('delegate_capability', independentBriefing, 'execute-independent'),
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
  const visible = supervisor.seen.flat().find(message => ToolMessage.isInstance(message)
    && message.tool_call_id === confirmation.tool_call_id);
  assert.ok(ToolMessage.isInstance(visible));
  assert.deepEqual(JSON.parse(visible.text), { plan: { runId: output.runId, plan: output.runSupervisorState.plan } });
  const executions = readCapabilityExecutions(output.messages);
  assert.equal(executions.length, 2);
  const [planned, independent] = executions;
  assert.equal(planned.call.id, 'execute-plan');
  assert.deepEqual(planned.call.args, planBriefing);
  assert.equal(planned.execution.workItemId, firstId);
  assert.equal(planned.execution.briefing, planBriefing.briefing);
  assert.equal(independent.call.id, 'execute-independent');
  assert.deepEqual(independent.call.args, independentBriefing);
  assert.equal(independent.execution.briefing, independentBriefing.briefing);
  assert.equal(independent.execution.independent, true);
  assert.equal(independent.execution.workItemId, independentId);
  assert.equal(executor.seen.length, 2);
  assert.equal(output.messages.at(-1)?.text, 'The independent finding is verified.');
});

for (const decision of ['approve', 'reject', 'cancel'] as const) test(`Once: delegates the latest prepared work and settles approval with ${decision}`, async () => {
  const approve = decision === 'approve';
  let executions = 0;
  let boundaries = 0;
  const privateEvidence = 'Private verification detail 74b8.';
  const publish = tool(() => {
    executions += 1;
    return privateEvidence;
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
  const earlierDraft = { ...work, objective: 'Verify the preliminary finding.' };
  const obsoleteBriefing = 'Check preliminary notes before the final instructions are known.';
  const input = buildOrchestratorRunInput([new HumanMessage(request)]);
  const submittedId = workItemId(input.runId, 'submit-identical-revision');
  const delegationArgs = decision === 'cancel' ? {} : { briefing };
  const selected = expectedDelegation(submittedId, delegationArgs.briefing ?? '');
  const dispatch = call('delegate_capability', delegationArgs, 'native-once');
  const blankBriefing = call('delegate_capability', { briefing: '  \n' }, 'blank-briefing');
  const preparation = [
    call('delegate_capability', {}, 'before-submit'),
    call('submit_work', { source: 'independent', ...earlierDraft }, 'submit-draft'),
    call('submit_work', { source: 'independent', ...work }, 'submit-revision'),
    call('submit_work', { source: 'independent', ...work }, 'submit-identical-revision'),
    call('submit_work', { source: 'independent', ...work, briefing: obsoleteBriefing }, 'submitted-briefing'),
    call('submit_work', { source: 'independent', ...work, capability: 'unlisted' }, 'unavailable-work'),
    blankBriefing,
    call('delegate_capability', { item: selected.item }, 'model-provided-item'),
    call('delegate_capability', { goal: oldPlan.adjustedGoal }, 'model-provided-goal'),
    call('delegate_capability', { origin: { source: 'plan' } }, 'model-provided-origin'),
    dispatch,
  ];
  const supervisor = new Model([...preparation, ...(approve ? [new AIMessage('Verified once.')] : [])]);
  const verify = call('verify_finding', {}, 'inner-check');
  const executor = new Model([verify, ...(approve ? [new AIMessage('Evidence verified.')] : [])]);
  const entry = new Model([]);
  const config = {
    models: { act: supervisor, answer: entry, subagent: executor },
    checkpoint: new MemorySaver(),
  };
  const graph = createOrchestratorGraph(config);
  const opts = { configurable: { thread_id: `once-${decision}`, registry, onDelegationComplete: () => { boundaries++; },
    reviewCapabilities: { humanReview: true, sessionAuthorization: false },
    globalReviewPolicy: { mode: 'require_authorization' } } };
  const seed = await graph.updateState(opts, { ...input,
    runEntryWork: 'once', runIterationCount: ORCHESTRATOR_MAX_ITERATIONS - 1,
    runUserRequest: request, runSupervisorState: structuredClone(oldPlan) }, 'delegationBoundary');
  await graph.invoke(null, { ...opts, configurable: { ...opts.configurable, ...seed.configurable } });
  const paused = await graph.getState(opts);
  assert.deepEqual(paused.values.runSupervisorState, oldPlan);
  assert.equal('independentWork' in paused.values, false);
  assert.deepEqual(paused.values.runPendingDelegation, {
    ...selected, runId: input.runId, toolCallId: 'native-once', goal: request, origin: { source: 'independent' },
  });
  assert.deepEqual(delegationRequest(paused.values.messages, 'native-once').tool_calls, dispatch.tool_calls);
  const pausedHistory = queryAgentMessages(paused.values.messages);
  assert.deepEqual(submissionIds(pausedHistory.main().select().messages), []);
  assert.deepEqual(submissionIds(pausedHistory.supervisor(paused.values.runId).select().messages), [
    'submit-draft', 'submit-draft', 'submit-revision', 'submit-revision',
    'submit-identical-revision', 'submit-identical-revision', 'submitted-briefing', 'submitted-briefing', 'unavailable-work', 'unavailable-work',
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
    const { executionStatus, guidance, ...item } = JSON.parse(receipt.text);
    assert.equal(executionStatus, 'not_started');
    assert.ok(typeof guidance === 'string' && guidance.trim());
    assert.deepEqual(item, { id: workItemId(paused.values.runId, callId), ...submitted });
    const saved = pausedHistory.supervisor(paused.values.runId).select().messages
      .find(m => ToolMessage.isInstance(m) && m.tool_call_id === callId);
    assert.ok(ToolMessage.isInstance(saved));
    assert.deepEqual(JSON.parse(saved.text), item);
    assert.equal(saved.artifact, undefined);
  }
  const invalidCalls = beforeDispatch.filter((message): message is ToolMessage => ToolMessage.isInstance(message) && message.status === 'error');
  assert.deepEqual(invalidCalls.map(message => message.tool_call_id),
    ['before-submit', 'submitted-briefing', 'unavailable-work', 'blank-briefing', 'model-provided-item', 'model-provided-goal', 'model-provided-origin']);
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
  const workerBriefing = materializeDelegation({ userRequest: request, task: work.objective, briefing: selected.briefing }).text;
  assert.equal(executor.seen[0].find(isDelegationBriefingMessage)?.text, workerBriefing);
  assert.ok(executor.seen[0].every(m => !m.text.includes(obsoleteBriefing)));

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
  assert.equal(result.execution.briefing, selected.briefing);
  assert.deepEqual(result.call.args, delegationArgs);
  assert.equal(result.result.reviewDecision, approve ? undefined : decision);
  const settledReceipt = output.messages.find(message => ToolMessage.isInstance(message) && message.tool_call_id === pending.id);
  assert.ok(ToolMessage.isInstance(settledReceipt));
  const settled = readCapabilityExecutionRecord(settledReceipt);
  assert.equal(settled?.kind, 'executed');
  const settledRecord = { kind: 'executed', execution: result.execution, result: result.result, goal: request };
  assert.deepEqual(settled, settledRecord);
  assert.deepEqual(JSON.parse(settledReceipt.text), result.result);
  for (const messages of [output.messages, ...supervisor.seen]) {
    assert.equal(messages.some(message => message.text.includes(privateEvidence)
      || (AIMessage.isInstance(message) && message.tool_calls?.some(call => call.id === 'inner-check'))
      || (ToolMessage.isInstance(message) && message.tool_call_id === 'inner-check')), false);
  }
  if (approve) {
    assert.equal(executor.seen.length, 2);
    const [privateCall, privateReceipt] = executor.seen[1].filter(message =>
      (AIMessage.isInstance(message) && message.tool_calls?.some(call => call.id === 'inner-check'))
      || (ToolMessage.isInstance(message) && message.tool_call_id === 'inner-check'));
    assert.ok(AIMessage.isInstance(privateCall) && ToolMessage.isInstance(privateReceipt));
    assert.deepEqual(privateCall.tool_calls, verify.tool_calls);
    assert.deepEqual([privateReceipt.name, privateReceipt.tool_call_id, privateReceipt.text], ['verify_finding', 'inner-check', privateEvidence]);
    assert.equal(executor.seen[1].find(isDelegationBriefingMessage)?.text, workerBriefing);
    assert.equal(supervisor.seen.length, preparation.length + 1);
    assert.deepEqual([...supervisor.toolNames.at(-1)!].sort(), supervisorTools);
    const replyInput = supervisor.seen.at(-1)!;
    const replayed = delegationRequest(replyInput, pending.id);
    assert.equal(replayed.id, delegationRequest(output.messages, pending.id).id);
    assert.deepEqual(replayed.tool_calls, dispatch.tool_calls);
    assert.deepEqual(delegationRequest(replyInput, 'blank-briefing').tool_calls, blankBriefing.tool_calls);
    const malformed = replyInput.find(message => ToolMessage.isInstance(message) && message.tool_call_id === 'blank-briefing');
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
  const delegationArgs = resume === 'capability-unavailable' ? { briefing: 'Verify the finding against the prior report.' } : {};
  const selected = expectedDelegation(submittedId, delegationArgs.briefing ?? '');
  const dispatch = call('delegate_capability', delegationArgs, 'once-failure');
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
  });
  let boundaries = 0;
  const options = { configurable: { thread_id: resume, registry, onDelegationComplete: () => { boundaries++; } } };
  await graph.updateState(options, { ...input,
    runUserRequest: request, runEntryWork: 'once', runSupervisorState: structuredClone(oldPlan) }, 'delegationBoundary');
  await graph.invoke(null, { ...options, interruptBefore: ['capability'] });
  const dispatched = await graph.getState(options);
  assert.deepEqual(dispatched.values.runSupervisorState, oldPlan);
  assert.deepEqual(dispatched.values.runPendingDelegation, {
    ...selected, runId: input.runId, toolCallId: 'once-failure', goal: request, origin: { source: 'independent' },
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
  assert.deepEqual(canonical.tool_calls?.[0]?.args, delegationArgs);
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
    assert.equal(record.execution.briefing, selected.briefing);
    assert.deepEqual(record.result, { status: 'missing_deliverable', delivery: null });
  } else {
    assert.deepEqual(record, { kind: 'rejected', workItemId: submittedId, independent: true, goal: request });
  }
  const reply = output.messages.at(-1);
  assert.equal(reply?.text, 'Could not verify this finding.');
  assert.deepEqual(readReplyDeliverables(reply), []);
});
