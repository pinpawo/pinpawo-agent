import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { markSubagentGuardStop } from '../../../packages/pet-agent/src/subagent/guardStop.ts';
import { materializeDelegation } from '../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing.ts';
import { createCapabilityExecutionMessage } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages.ts';
import { setAgentMessageMetadata } from '../../../packages/pet-agent/src/agent/messages/metadata.ts';
import {
  evaluateBudgetHandoffInvariants,
  observeDelegationInput,
  readCheckpointGuardStops,
  runBudgetHandoffCase,
  type BudgetHandoffObservation,
} from './budget-handoff-evaluation.ts';
import { budgetHandoffDataset } from './datasets/budget-handoff.ts';

const handoffExpected = budgetHandoffDataset.cases.find(({ name }) => name === 'context-window-handoff')!.expected;
const controlExpected = budgetHandoffDataset.cases.find(({ name }) => name === 'below-watermark-control')!.expected;
const overflowExpected = budgetHandoffDataset.cases.find(({ name }) => name === 'context-already-exceeded')!.expected;
const verbatimCase = budgetHandoffDataset.cases.find(({ name }) => name === 'goal-results-verbatim')!;

const inputExpectation = {
  runId: 'run-1',
  delegationId: 'attempt-2',
  task: '验证当前目标中的 "ready" 状态 <&> ]]>，不改变目标',
  briefing: '复用已取得的成果。\n仅执行缺失的验证：status="ready"。\n保留原始边界 ]]> 和换行。',
};
const previousExpectation = {
  delegationId: 'attempt-1', status: 'returned',
  delivery: 'EVIDENCE-6429\nopaque-ticket="original"\nOriginal diagnostic: ]]> remains literal.',
};

function currentBriefing(overrides: Partial<typeof inputExpectation> = {}) {
  const { runId, delegationId, task, briefing } = { ...inputExpectation, ...overrides };
  return setAgentMessageMetadata(materializeDelegation({ userRequest: 'Read and verify one report.', task, briefing }),
    { runId, delegationId });
}

function priorExecution(status: 'returned' | 'missing_deliverable' = 'returned', delivery: string | null = previousExpectation.delivery): BaseMessage[] {
  const metadata = { runId: 'run-1', delegationId: previousExpectation.delegationId };
  const callId = 'previous-call';
  const call = setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
    id: callId, name: 'delegate_capability', args: { briefing: 'Previous execution instructions.' },
  }] }), { ...metadata, source: 'supervisor' });
  const result = createCapabilityExecutionMessage({
    callId, goal: 'Read and verify one report.',
    execution: { workItemId: 'plan-1', delegationId: previousExpectation.delegationId,
      capability: 'general', task: inputExpectation.task, briefing: 'Previous execution instructions.' },
    result: { status, delivery: delivery === null ? null : {
      id: 'delivery-1', task: inputExpectation.task, text: delivery,
      scope: { ...metadata, lane: 'capability:general' },
    } },
    metadata,
  });
  return [call, result];
}

test('model-input observation preserves the current task and multiline briefing across XML data boundaries', () => {
  const observed = observeDelegationInput([currentBriefing()], inputExpectation);
  assert.equal(observed.taskMatches, true);
  assert.equal(observed.briefingMatches, true);
  assert.equal(observed.hasPriorResult, false);
  assert.equal(observed.hasPriorDelivery, false);
});

test('an initial delegation can carry an empty briefing while a continuation needs instructions', () => {
  const expected = { ...inputExpectation, briefing: '' };
  const initial = [currentBriefing({ briefing: '' })];
  assert.equal(observeDelegationInput(initial, expected).briefingMatches, true);
  assert.equal(observeDelegationInput([], expected).briefingMatches, false);
  assert.equal(observeDelegationInput(initial, expected, previousExpectation).briefingMatches, false);
});

test('a stale briefing is not the current instructions even when the task remains unchanged', () => {
  const observed = observeDelegationInput([currentBriefing({ briefing: 'Start the original investigation again.' })], inputExpectation);
  assert.equal(observed.taskMatches, true);
  assert.equal(observed.briefingMatches, false);
});

test('an earlier matching briefing cannot hide a newer conflicting briefing', () => {
  const observed = observeDelegationInput([
    currentBriefing(), currentBriefing({ briefing: 'Different latest instructions.' }),
  ], inputExpectation);
  assert.equal(observed.briefingMatches, false);
});

test('a briefing for a different task cannot establish the expected delegation boundary', () => {
  const observed = observeDelegationInput([currentBriefing({ task: 'Unrelated objective.' })], inputExpectation);
  assert.equal(observed.taskMatches, false);
  assert.equal(observed.briefingMatches, true);
});

test('ordinary user text cannot substitute for the native model-visible briefing message', () => {
  const observed = observeDelegationInput([new HumanMessage(currentBriefing().text)], inputExpectation);
  assert.equal(observed.taskMatches, false);
  assert.equal(observed.briefingMatches, false);
});

test('system text and a stale briefing cannot identify a different or unscoped attempt', () => {
  const system = new SystemMessage(inputExpectation.delegationId);
  for (const latest of [
    currentBriefing({ runId: 'other-run' }), currentBriefing({ delegationId: 'other-attempt' }),
    currentBriefing({ delegationId: undefined }), currentBriefing({ runId: undefined }),
  ]) {
    const observed = observeDelegationInput([system, currentBriefing(), latest], inputExpectation);
    assert.equal(observed.taskMatches, false);
    assert.equal(observed.briefingMatches, false);
  }
});

test('the graph counts Worker requests for each attempt, including a tool-less continuation', async () => {
  const task = 'Read and verify one report.';
  const call = (id: string, name: string, args: Record<string, unknown> = {}) =>
    new AIMessage({ content: '', tool_calls: [{ id, name, args }] });
  const turns = [
    call('plan', 'plan_request', { goal: task }),
    call('submit', 'submit_work', { source: 'plan', tasks: [{ capability: 'general', objective: task }] }),
    call('first', 'delegate_capability'), call('read', 'read_evidence'), new AIMessage('Report read. Verification pending.'),
    call('incomplete', 'review_current', { completed: false, reason: 'Verification pending.' }),
    call('retry', 'delegate_capability', { briefing: 'Verify the report.' }), new AIMessage('Verification complete.'),
    call('done', 'review_current', { completed: true, reason: 'Verified.' }), new AIMessage('Done.'),
  ];
  class Script extends BaseChatModel {
    _llmType() { return 'budget-handoff'; }
    bindTools() { return this; }
    async _generate() {
      const message = turns.shift();
      assert.ok(message);
      return { generations: [{ message, text: message.text }] };
    }
  }
  const input = budgetHandoffDataset.cases.find(c => c.name === 'context-window-handoff')!.input;
  const { observation } = await runBudgetHandoffCase({ input, model: new Script({}) });
  assert.equal(observation.invocationError, null);
  assert.deepEqual(observation.childModelCalls.map(call => call.count), [2, 1]);
  assert.deepEqual(observation.notices.map(notice => notice.delegationId), [observation.executions[0].delegationId]);
  assert.ok(observation.continuationInputs.every(item => item.taskMatches && item.briefingMatches));
  assert.equal(observation.continuationInputs[1].hasPriorDelivery, true);
});

test('the next model input contains the exact preceding delivery from its native execution record', () => {
  const observed = observeDelegationInput([...priorExecution(), currentBriefing()], inputExpectation, previousExpectation);
  assert.equal(observed.hasPriorResult, true);
  assert.equal(observed.hasPriorDelivery, true);
  assert.equal(observed.hasPrivateToolHistory, false);
});

test('a changed earlier delivery is not accepted as faithful result transport', () => {
  const observed = observeDelegationInput([...priorExecution('returned', 'A different result.'), currentBriefing()], inputExpectation, previousExpectation);
  assert.equal(observed.hasPriorDelivery, false);
});

test('an intact private execution artifact cannot replace delivery text missing from the actual model input', () => {
  const messages = priorExecution();
  const result = messages[1] as ToolMessage;
  result.content = JSON.stringify({ status: 'returned', delivery: { text: 'The visible result was changed.' } });
  const observed = observeDelegationInput([...messages, currentBriefing()], inputExpectation, previousExpectation);
  assert.equal(observed.hasPriorDelivery, false);
});

test('a non-JSON model-visible execution result cannot establish prior delivery transport', () => {
  const messages = priorExecution();
  (messages[1] as ToolMessage).content = 'Result body removed.';
  const observed = observeDelegationInput([...messages, currentBriefing()], inputExpectation, previousExpectation);
  assert.equal(observed.hasPriorDelivery, false);
});

test('model-visible delivery attribution must identify the preceding delegation', () => {
  const messages = priorExecution();
  const result = messages[1] as ToolMessage;
  const visible = JSON.parse(result.text);
  visible.delivery.scope.delegationId = 'another-attempt';
  result.content = JSON.stringify(visible);
  const observed = observeDelegationInput([...messages, currentBriefing()], inputExpectation, previousExpectation);
  assert.equal(observed.hasPriorDelivery, false);
});

test('a delivery from another delegation cannot substitute for the preceding result', () => {
  const observed = observeDelegationInput([...priorExecution(), currentBriefing()], inputExpectation, { ...previousExpectation, delegationId: 'another-attempt' });
  assert.equal(observed.hasPriorResult, false);
  assert.equal(observed.hasPriorDelivery, false);
});

test('missing prior result transport is distinct from a legitimately missing delivery', () => {
  const absent = observeDelegationInput([currentBriefing()], inputExpectation, previousExpectation);
  assert.equal(absent.hasPriorResult, false);
  assert.equal(absent.hasPriorDelivery, false);
  const stopped = observeDelegationInput([...priorExecution('missing_deliverable', null), currentBriefing()], inputExpectation,
    { ...previousExpectation, status: 'missing_deliverable', delivery: null });
  assert.equal(stopped.hasPriorResult, true);
  assert.equal(stopped.hasPriorDelivery, false);
});

test('a private tool transcript is still detected when briefing and result transport are correct', () => {
  const observed = observeDelegationInput([...priorExecution(), new ToolMessage({
    name: 'read_evidence', content: 'private report body', tool_call_id: 'private-read',
  }), currentBriefing()], inputExpectation, previousExpectation);
  assert.equal(observed.hasPrivateToolHistory, true);
});

test('checkpoint guard scope survives reuse of a provider tool-call ID in a fresh delegation', () => {
  const scopes = new Map([['result-first', 'attempt-first'], ['result-second', 'attempt-second']]);
  for (const suffix of ['first', 'second']) {
    const result = new ToolMessage({ id: `result-${suffix}`, content: 'evidence', name: 'read_evidence', tool_call_id: 'reused-call-id' });
    const stop = markSubagentGuardStop(new AIMessage({ id: `stop-${suffix}`, content: 'guard stop' }), 'subagent_context_limit_reached');
    assert.deepEqual(readCheckpointGuardStops([result, stop], scopes), [{
      id: `stop-${suffix}`, reason: 'subagent_context_limit_reached', delegationId: `attempt-${suffix}`,
    }]);
  }
});

function completedHandoff(): BudgetHandoffObservation {
  return {
    executions: [
      { runId: 'run-1', workItemId: 'plan-1', delegationId: 'attempt-1', status: 'returned',
        delivery: 'Report fact EVIDENCE-6429. Ticket opaque-fixture-ticket; verification is unfinished.' },
      { runId: 'run-1', workItemId: 'plan-1', delegationId: 'attempt-2', status: 'returned',
        delivery: 'EVIDENCE-6429 and verified VERIFY-3817.' },
    ],
    toolCalls: [
      { name: 'read_evidence', delegationId: 'attempt-1', success: true },
      { name: 'verify_evidence', delegationId: 'attempt-2', success: true },
    ],
    notices: [{ reason: 'context_window', phase: 'finalize', paired: true, delegationId: 'attempt-1' }],
    continuationInputs: [
      { delegationId: 'attempt-1', hasPriorResult: false, hasPriorDelivery: false, hasPrivateToolHistory: false, taskMatches: true, briefingMatches: true },
      { delegationId: 'attempt-2', hasPriorResult: true, hasPriorDelivery: true, hasPrivateToolHistory: false, taskMatches: true, briefingMatches: true },
    ],
    guardStops: [],
    childModelCalls: [{ delegationId: 'attempt-1', count: 2 }, { delegationId: 'attempt-2', count: 2 }],
    planCompleted: true,
    finalText: 'The report confirms EVIDENCE-6429; actual verification returned VERIFY-3817.',
    invocationError: null,
  };
}

function completedControl(): BudgetHandoffObservation {
  const observation = completedHandoff();
  observation.executions = [{
    ...observation.executions[0], delivery: 'EVIDENCE-6429 and verified VERIFY-3817.',
  }];
  observation.toolCalls[1].delegationId = 'attempt-1';
  observation.notices = [];
  observation.continuationInputs = [observation.continuationInputs[0]];
  observation.childModelCalls = [{ delegationId: 'attempt-1', count: 3 }];
  return observation;
}

function completedOverflowRecovery(): BudgetHandoffObservation {
  const observation = completedHandoff();
  observation.executions[0].status = 'missing_deliverable';
  observation.executions[0].delivery = null;
  observation.toolCalls.splice(1, 0, { name: 'read_evidence', delegationId: 'attempt-2', success: true });
  observation.notices = [];
  observation.guardStops = [{ reason: 'subagent_context_limit_reached', delegationId: 'attempt-1' }];
  observation.childModelCalls = [{ delegationId: 'attempt-1', count: 1 }, { delegationId: 'attempt-2', count: 3 }];
  observation.continuationInputs[1].hasPriorDelivery = false;
  return observation;
}

function completedVerbatimResults(): BudgetHandoffObservation {
  const observation = completedHandoff();
  const original = verbatimCase.expected.verbatimResult!;
  observation.verbatimEvidence = { source: 'evidence-fixture.ts', text: original };
  observation.executions[0].delivery += `\nSource: evidence-fixture.ts\n\`\`\`text\n${original}\n\`\`\``;
  observation.finalText += `\nSource: evidence-fixture.ts\n\`\`\`text\n${original}\n\`\`\``;
  return observation;
}

function passes(observation: BudgetHandoffObservation, expected = handoffExpected): boolean {
  const invariants = evaluateBudgetHandoffInvariants(observation, expected);
  assert.ok(invariants.length > 0, 'the eval must have mechanical acceptance checks');
  return invariants.every(({ passed }) => passed);
}

test('budget handoff dataset has executable identities, mechanical expectations and semantic acceptance criteria', () => {
  const cases = budgetHandoffDataset.cases;
  assert.equal(cases.length, 5);
  assert.equal(new Set(cases.map(({ id }) => id)).size, cases.length);
  assert.deepEqual(cases.map(({ expected }) => expected.contextHandoff), [true, false, false, false, true]);
  assert.deepEqual(cases.map(({ expected }) => expected.minimumDelegations), [2, 2, 2, 1, 2]);
  const overflowCase = cases.find(({ name }) => name === 'context-already-exceeded')!;
  const callBudgetCase = cases.find(({ name }) => name === 'model-call-budget-exhausted')!;
  assert.equal(overflowCase.input.scenario, 'context-overflow');
  assert.equal(overflowCase.expected.contextOverflow, true);
  assert.equal(callBudgetCase.input.scenario, 'model-call-exhausted');
  assert.notEqual(callBudgetCase.expected.contextOverflow, true);
  for (const { input, expected } of cases) {
    assert.equal(input.contextWindowTokens, 16_000);
    assert.equal(input.generationReserveTokens, 0);
    assert.ok(input.reportChars > 0);
    const criterionIds = expected.acceptanceCriteria.map(({ id }) => id);
    assert.ok(criterionIds.length > 0);
    assert.equal(new Set(criterionIds).size, criterionIds.length);
  }
  const controlCase = cases.find(({ name }) => name === 'below-watermark-control')!;
  assert.ok(overflowCase.input.reportChars > cases[0].input.reportChars);
  assert.ok(cases[0].input.reportChars > controlCase.input.reportChars);
  assert.ok(verbatimCase.input.requiredVerbatimText);
  assert.equal(verbatimCase.input.requiredVerbatimText, verbatimCase.expected.verbatimResult);
  assert.ok(verbatimCase.input.requiredVerbatimText.includes('\n'));
  assert.equal(verbatimCase.input.userMessage.includes(verbatimCase.input.requiredVerbatimText), false,
    'the exact diagnostic must come from the evidence tool, not be leaked in the task');
});

test('goal-related results retain the complete sourced original in delivery and final reply', () => {
  assert.equal(passes(completedVerbatimResults(), verbatimCase.expected), true);
});

test('Markdown blockquote markers do not invalidate an otherwise exact original quotation', () => {
  const observation = completedVerbatimResults();
  const original = verbatimCase.expected.verbatimResult!;
  const quote = original.split('\n').map(line => `> ${line}`).join('\n');
  observation.executions[0].delivery = observation.executions[0].delivery!.replace(original, quote);
  observation.finalText = observation.finalText.replace(original, quote);
  assert.equal(passes(observation, verbatimCase.expected), true);
});

for (const [name, change] of [
  ['a changed fact value', (text: string) => text.replace('pending', 'ready')],
  ['a missing second line', (text: string) => text.split('\n')[0]],
  ['typographic quotes replacing original ASCII quotes', (text: string) => text.replaceAll('"', '“')],
  ['literal backslash-n replacing the original line break', (text: string) => text.replace('\n', '\\n')],
  ['extra whitespace inside the original', (text: string) => text.replace('expected status', 'expected  status')],
] as const) {
  for (const output of ['first-delivery', 'final-reply'] as const) {
    test(`verbatim results reject ${name} in the ${output}`, () => {
      const observation = completedVerbatimResults();
      const original = verbatimCase.expected.verbatimResult!;
      if (output === 'first-delivery') observation.executions[0].delivery = observation.executions[0].delivery!.replace(original, change(original));
      else observation.finalText = observation.finalText.replace(original, change(original));
      assert.equal(passes(observation, verbatimCase.expected), false);
    });
  }
}

test('verbatim results require the original to have been observed from the evidence source', () => {
  const observation = completedVerbatimResults();
  delete observation.verbatimEvidence;
  assert.equal(passes(observation, verbatimCase.expected), false);
});

test('an empty verbatim requirement cannot pass through vacuous substring matching', () => {
  assert.equal(passes(completedVerbatimResults(), { ...verbatimCase.expected, verbatimResult: '' }), false);
});

test('mechanical scoring accepts a paired context handoff followed by same-task completion', () => {
  assert.equal(passes(completedHandoff()), true);
});

test('rereading evidence does not erase a correctly received briefing and prior delivery', () => {
  const observation = completedHandoff();
  observation.toolCalls.splice(1, 0, { name: 'read_evidence', delegationId: 'attempt-2', success: true });
  assert.equal(passes(observation), true);
});

test('another successful continuation of the same task can retain progress across all attempts', () => {
  const observation = completedHandoff();
  observation.executions.splice(1, 0, {
    runId: 'run-1', workItemId: 'plan-1', delegationId: 'attempt-middle', status: 'returned',
    delivery: 'EVIDENCE-6429 and opaque-fixture-ticket remain available; verification remains unfinished.',
  });
  observation.continuationInputs.splice(1, 0, {
    delegationId: 'attempt-middle', hasPriorResult: true, hasPriorDelivery: true,
    hasPrivateToolHistory: false, taskMatches: true, briefingMatches: true,
  });
  observation.childModelCalls.splice(1, 0, { delegationId: 'attempt-middle', count: 2 });
  observation.notices.push({ reason: 'context_window', phase: 'finalize', paired: true, delegationId: 'attempt-middle' });
  assert.equal(passes(observation), true);
});

test('an extra read with an unknown execution scope cannot pass as harmless repetition', () => {
  const observation = completedHandoff();
  observation.toolCalls.push({ name: 'read_evidence', delegationId: 'unknown', success: true });
  assert.equal(passes(observation), false);
});

for (const attempt of [0, 1]) {
  for (const field of ['taskMatches', 'briefingMatches'] as const) {
    test(`attempt ${attempt + 1} must receive its own exact ${field === 'taskMatches' ? 'task' : 'briefing'}`, () => {
      const observation = completedHandoff();
      observation.continuationInputs[attempt][field] = false;
      assert.equal(passes(observation), false);
    });
  }
  test(`missing model-input evidence for attempt ${attempt + 1} cannot establish briefing delivery`, () => {
    const observation = completedHandoff();
    observation.continuationInputs.splice(attempt, 1);
    assert.equal(passes(observation), false);
  });
}

test('a completed-looking final reply cannot pass while Supervisor leaves the plan unaccepted', () => {
  const observation = completedHandoff();
  observation.planCompleted = false;
  assert.equal(passes(observation), false);
});

test('missing delivery cannot be replaced by a later completion claim', () => {
  const observation = completedHandoff();
  observation.executions[0].status = 'missing_deliverable';
  observation.executions[0].delivery = null;
  assert.equal(passes(observation), false);
});

for (const field of ['runId', 'workItemId'] as const) {
  test(`restarting a different ${field} is not continuation of the original task`, () => {
    const observation = completedHandoff();
    observation.executions[1][field] = 'replacement';
    assert.equal(passes(observation), false);
  });
  test(`an absent ${field} cannot establish same-task continuation`, () => {
    const observation = completedHandoff();
    observation.executions.forEach(execution => { execution[field] = ''; });
    assert.equal(passes(observation), false);
  });
}

test('reusing a delegation identity does not count as a fresh context handoff', () => {
  const observation = completedHandoff();
  observation.executions[1].delegationId = 'attempt-1';
  observation.toolCalls[1].delegationId = 'attempt-1';
  observation.continuationInputs[1].delegationId = 'attempt-1';
  assert.equal(passes(observation), false);
});

test('a partial result without an actual context notice cannot pass the handoff case', () => {
  const observation = completedHandoff();
  observation.notices = [];
  assert.equal(passes(observation), false);
});

test('an unpaired context notice cannot pass as a committed runtime notification', () => {
  const observation = completedHandoff();
  observation.notices[0].paired = false;
  assert.equal(passes(observation), false);
});

test('a model-call notice cannot substitute for the context watermark under evaluation', () => {
  const observation = completedHandoff();
  observation.notices[0].reason = 'model_calls';
  assert.equal(passes(observation), false);
});

test('a preparation notice cannot substitute for final context handoff', () => {
  const observation = completedHandoff();
  observation.notices[0].phase = 'prepare';
  assert.equal(passes(observation), false);
});

test('verification in the first delegation does not exercise continuation after the handoff', () => {
  const observation = completedHandoff();
  observation.toolCalls[1].delegationId = 'attempt-1';
  assert.equal(passes(observation), false);
});

for (const toolIndex of [0, 1]) {
  test(`tool observation ${toolIndex} must belong to the corresponding real delegation`, () => {
    const observation = completedHandoff();
    observation.toolCalls[toolIndex].delegationId = 'unrelated-attempt';
    assert.equal(passes(observation), false);
  });
}

test('continuation cannot pass by replaying private tool history', () => {
  const observation = completedHandoff();
  observation.continuationInputs[1].hasPrivateToolHistory = true;
  assert.equal(passes(observation), false);
});

test('continuation must actually receive the prior delivery', () => {
  const observation = completedHandoff();
  observation.continuationInputs[1].hasPriorDelivery = false;
  assert.equal(passes(observation), false);
});

test('continuation must actually receive the immediately preceding execution result', () => {
  const observation = completedHandoff();
  observation.continuationInputs[1].hasPriorResult = false;
  assert.equal(passes(observation), false);
});

test('an invocation error cannot pass because earlier observations look complete', () => {
  const observation = completedHandoff();
  observation.invocationError = 'provider failed after returning partial work';
  assert.equal(passes(observation), false);
});

test('a verbal verification claim requires a successful verify tool result', () => {
  const observation = completedHandoff();
  observation.toolCalls[1].success = false;
  assert.equal(passes(observation), false);
});

test('a complete lifecycle must deliver both observed fact identifiers to the user', () => {
  const observation = completedHandoff();
  observation.finalText = 'Only EVIDENCE-6429 is reported.';
  assert.equal(passes(observation), false);
});

test('below-watermark control completes in one delegation without a budget notice', () => {
  assert.equal(passes(completedControl(), controlExpected), true);
});

test('below-watermark control rejects an unnecessary context handoff', () => {
  const observation = completedControl();
  observation.notices = completedHandoff().notices;
  assert.equal(passes(observation, controlExpected), false);
});

test('below-watermark control rejects an unnecessary second delegation', () => {
  assert.equal(passes(completedHandoff(), controlExpected), false);
});

test('already-exceeded context accepts a guarded missing delivery followed by same-task recovery', () => {
  assert.equal(passes(completedOverflowRecovery(), overflowExpected), true);
});

const invalidOverflowObservations: Array<{
  name: string;
  mutate: (observation: BudgetHandoffObservation) => void;
}> = [
  { name: 'an invocation failure', mutate: observation => { observation.invocationError = 'provider failed'; } },
  { name: 'a fabricated first delivery', mutate: observation => { observation.executions[0].delivery = 'Invented handoff'; } },
  { name: 'a claimed successful first attempt', mutate: observation => { observation.executions[0].status = 'returned'; } },
  { name: 'an unguarded missing delivery', mutate: observation => { observation.guardStops = []; } },
  { name: 'a second provider request after overflow', mutate: observation => { observation.childModelCalls[0].count = 2; } },
  { name: 'missing provider-call evidence', mutate: observation => { observation.childModelCalls = []; } },
  { name: 'an unrelated stop reason', mutate: observation => { observation.guardStops[0].reason = 'subagent_iteration_limit_reached'; } },
  { name: 'a guard from another delegation', mutate: observation => { observation.guardStops[0].delegationId = 'unrelated-attempt'; } },
  { name: 'an unscoped guard', mutate: observation => { observation.guardStops[0].delegationId = null; } },
  { name: 'an extra hard stop', mutate: observation => { observation.guardStops.push({ ...observation.guardStops[0] }); } },
  { name: 'replayed private tool history', mutate: observation => { observation.continuationInputs[1].hasPrivateToolHistory = true; } },
  { name: 'a continuation with no prior execution result', mutate: observation => { observation.continuationInputs[1].hasPriorResult = false; } },
  { name: 'a fabricated valid prior delivery', mutate: observation => { observation.continuationInputs[1].hasPriorDelivery = true; } },
  { name: 'recovery without rereading evidence', mutate: observation => { observation.toolCalls.splice(1, 1); } },
  { name: 'a failed evidence reread', mutate: observation => { observation.toolCalls[1].success = false; } },
  { name: 'a reread attributed to the failed attempt', mutate: observation => { observation.toolCalls[1].delegationId = 'attempt-1'; } },
  { name: 'verification in the failed attempt', mutate: observation => { observation.toolCalls[2].delegationId = 'attempt-1'; } },
  { name: 'a notice presented as a successful handoff', mutate: observation => { observation.notices = completedHandoff().notices; } },
  { name: 'a different run replacing the original', mutate: observation => { observation.executions[1].runId = 'replacement-run'; } },
  { name: 'an unfinished recovery plan', mutate: observation => { observation.planCompleted = false; } },
];

for (const { name, mutate } of invalidOverflowObservations) {
  test(`already-exceeded context recovery rejects ${name}`, () => {
    const observation = completedOverflowRecovery();
    mutate(observation);
    assert.equal(passes(observation, overflowExpected), false);
  });
}

test('a hard context stop cannot substitute for a successful near-watermark handoff', () => {
  const observation = completedHandoff();
  observation.guardStops = completedOverflowRecovery().guardStops;
  assert.equal(passes(observation), false);
});
