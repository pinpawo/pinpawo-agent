import { visibleItems } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { orchestratorLifecycleCompositionDataset } from '../datasets/orchestrator-lifecycle-composition.ts';
import type { LifecycleCompositionJudgeInput } from '../lifecycle-composition-evaluation.ts';
import type {
  PromptEvalModelMetadata,
  PromptEvalRevision,
} from '../prompt-eval-report.ts';
import {
  createLifecycleCompositionReport,
  LIFECYCLE_COMPOSITION_REPORT_VERSION,
  runLifecycleCase,
} from './run-lifecycle-composition.eval.ts';

function metadata(
  role: 'subject' | 'judge',
  profileId: string,
): PromptEvalModelMetadata {
  return {
    role,
    profileId,
    fingerprint: `${profileId}-fingerprint`,
    provider: 'test',
    family: 'test',
    model: profileId,
    endpointOrigin: `https://${profileId}.example.test`,
    contextWindowTokens: 32_000,
    maxOutputTokens: null,
    temperature: 0,
    reasoningEffort: 'provider-default',
    timeoutMs: 1000,
    inputModalities: ['text'],
  };
}

const revision: PromptEvalRevision = {
  commit: 'candidate',
  harnessCommit: 'harness',
  dirty: false,
  workingTreeDiffSha256: null,
  changedPaths: [],
};

test('lifecycle report V3 records independent subject and judge profiles', () => {
  const report = createLifecycleCompositionReport({
    revision,
    model: metadata('subject', 'subject'),
    structuredOutputMethod: 'not-applicable',
    evaluator: {
      version: 'lifecycle-outcome-v1',
      model: metadata('judge', 'judge'),
      structuredOutputMethod: 'jsonSchema',
    },
    selection: {
      dataset: 'test',
      cases: [],
      repeats: 1,
    },
    results: [],
    summaries: [],
    totals: { points: 0, maxScored: 0, maxPossible: 0, passed: 0, scored: 0,
      fixtureUnavailable: 0, judgeErrors: 0, invokeErrors: 0 },
    usage: {
      subject: null,
      evaluator: null,
      estimatedCostUsd: null,
    },
  });

  assert.equal(report.reportVersion, LIFECYCLE_COMPOSITION_REPORT_VERSION);
  assert.equal(report.reportVersion, 3);
  assert.equal(report.model.role, 'subject');
  assert.equal(report.model.profileId, 'subject');
  assert.equal(report.evaluator.model.role, 'judge');
  assert.equal(report.evaluator.model.profileId, 'judge');
  assert.equal('baseUrl' in report.model, false);
  assert.equal('apiKey' in report.model, false);
});

function toolCall(name: string, args: Record<string, unknown>, id: string) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
}

class ScriptedModel extends BaseChatModel {
  constructor(private readonly replies: Array<AIMessage | ((messages: BaseMessage[]) => AIMessage)>) {
    super({});
  }
  _llmType() { return 'lifecycle-scripted'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    const reply = this.replies.shift();
    assert.ok(reply, 'unexpected model invocation');
    const message = typeof reply === 'function' ? reply(messages) : reply;
    return { generations: [{ message, text: message.text }] };
  }
}

test('lifecycle runner grades final public output and actual Worker operations through the root graph', async () => {
  const testCase = orchestratorLifecycleCompositionDataset.cases.find(({ name }) => name === 'user-input-required')!;
  const objective = 'Determine what is needed to inspect staging.';
  const dispatchText = 'I will confirm which staging settings are available.';
  const answer = 'I checked the configuration. Please provide the staging URL and read-only access.';
  const subjectModel = new ScriptedModel([
    toolCall('plan_request', { goal: objective }, 'entry'),
    toolCall('update_plan', { add: [{ capability: 'workspace_analysis', objective }] }, 'plan'),
    messages => new AIMessage({ content: dispatchText, tool_calls: [
      { name: 'delegate_capability', args: { item: visibleItems(messages)[0].id }, id: 'delegate' },
    ] }),
    toolCall('check_fixture_staging_access', {}, 'check-access'),
    messages => {
      assert.ok(messages.some(message => ToolMessage.isInstance(message) && message.tool_call_id === 'check-access'
        && message.text.includes('both unset')));
      return new AIMessage('Staging has no URL or read-only access in the process environment.');
    },
    new AIMessage(answer),
  ]);
  let judgmentInput: LifecycleCompositionJudgeInput | undefined;
  const judge = { withStructuredOutput: () => ({ invoke: async (messages: BaseMessage[]) => {
    judgmentInput = JSON.parse(messages[1].text);
    return { outcome: 'acceptable-blocked', reasons: ['The requested parameters are unavailable.'] };
  } }) } as unknown as BaseChatModel;
  const result = await runLifecycleCase({ testCase, repeat: 1, subjectModel, judge: { model: judge } });
  assert.equal(result.status, 'scored', result.error ?? '');
  assert.equal(result.grade?.score, 3);
  assert.deepEqual(judgmentInput?.turns[0].assistantMessages, [dispatchText, answer]);
  assert.deepEqual(judgmentInput?.turns[0].operations.map(({ tool, status }) => [tool, status]), [
    ['check_fixture_staging_access', 'observed'],
  ]);
  const [turn] = result.turns;
  assert.equal(turn.modelRequests[0].toolCalls[0].name, 'plan_request');
  assert.equal(turn.delegations.length, 1);
  const [settled] = turn.delegations;
  assert.equal(settled.toolCallId, 'delegate');
  assert.ok('delegationId' in settled, 'the native call settled as executed');
  assert.ok(turn.modelRequests.some(request => request.role === 'worker' && request.delegationId === settled.delegationId
    && request.privateToolPairs.some(pair => pair.toolCallId === 'check-access')));
  assert.equal(result.diagnostics[0].passed, true, result.diagnostics[0].details);
});

test('a retry inherits its published Note in the briefing without replaying a private pair or leaking to another item', async () => {
  const testCase = orchestratorLifecycleCompositionDataset.cases.find(({ name }) => name === 'single-task-completion')!;
  const tasks = [
    { capability: 'workspace_analysis', objective: 'Check the Node version and CI build command.' },
    { capability: 'workspace_analysis', objective: 'Check the configured deployment region.' },
  ];
  const note = 'Check package engines before comparing CI.';
  const initialInputs: BaseMessage[][] = [];
  const subjectModel = new ScriptedModel([
    toolCall('plan_request', { goal: testCase.input.turns[0].userMessage }, 'entry'),
    toolCall('update_plan', { add: tasks }, 'plan'),
    messages => toolCall('delegate_capability', { item: visibleItems(messages)[0].id }, 'first'),
    new AIMessage({ content: note, tool_calls: toolCall('read_fixture_file', { path: 'package.json' }, 'package').tool_calls }),
    new AIMessage('Node 24.x. The workflow build command still needs checking.'),
    messages => toolCall('delegate_capability', { item: visibleItems(messages)[0].id, briefing: 'Use the Node finding and check the workflow.' }, 'retry'),
    messages => {
      initialInputs.push(messages);
      return toolCall('read_fixture_file', { path: '.github/workflows/release.yml' }, 'workflow');
    },
    new AIMessage('CI uses Node 24 and runs npm run build.'),
    messages => toolCall('update_plan', { complete: [visibleItems(messages)[0].id] }, 'accept-a'),
    messages => toolCall('delegate_capability', { item: visibleItems(messages)[1].id }, 'next'),
    messages => {
      initialInputs.push(messages);
      return toolCall('read_fixture_file', { path: 'deploy/release.json' }, 'region');
    },
    new AIMessage('The region is null.'),
    messages => toolCall('update_plan', { complete: [visibleItems(messages)[1].id] }, 'accept-b'),
    new AIMessage('CI builds on Node 24 with npm run build. The deployment region is not pinned.'),
  ]);
  const judge = { withStructuredOutput: () => ({ invoke: async () => ({
    outcome: 'complete', reasons: ['The reply reports the observed configuration.'],
  }) }) } as unknown as BaseChatModel;
  const result = await runLifecycleCase({ testCase, repeat: 1, subjectModel, judge: { model: judge } });
  assert.equal(result.status, 'scored', result.error ?? '');
  const [turn] = result.turns;
  const [first, retry, next] = turn.delegations;
  assert.deepEqual(turn.delegations.map(call => call.toolCallId), ['first', 'retry', 'next']);
  assert.ok('delegationId' in first && 'delegationId' in retry && 'delegationId' in next);
  assert.equal(retry.workItemId, first.workItemId);
  assert.notEqual(next.workItemId, first.workItemId);
  assert.notEqual(retry.delegationId, first.delegationId);

  const requestsFor = (id: string) => turn.modelRequests.filter(request => request.role === 'worker' && request.delegationId === id);
  const originalPair = requestsFor(first.delegationId).at(-1)?.privateToolPairs.find(pair => pair.toolCallId === 'package');
  assert.ok(originalPair?.requestMessageId && originalPair.resultMessageId, 'The original Worker input contains the package tool call and result.');
  const [sameItem, otherItem] = initialInputs;
  const packageResult = turn.operations[0].result;
  assert.ok(packageResult);
  for (const marker of [note, packageResult]) {
    assert.ok(sameItem.at(-1)?.text.includes(marker));
    assert.ok(!otherItem.some(message => message.text.includes(marker)));
  }
  assert.deepEqual(requestsFor(retry.delegationId)[0]?.privateToolPairs, []);
  assert.deepEqual(requestsFor(next.delegationId)[0]?.privateToolPairs, []);
  assert.deepEqual(turn.operations.map(op => op.target), ['package.json', '.github/workflows/release.yml', 'deploy/release.json']);
  assert.ok(turn.modelRequests.filter(request => request.role !== 'worker').every(request => !request.privateToolPairs.length));
  assert.ok(result.diagnostics.every(check => check.passed), JSON.stringify(result.diagnostics));
});

test('lifecycle standard and long E2E groups are separate and exhaustive', async () => {
  const { selectLifecycleCompositionCases } = await import('./run-lifecycle-composition.eval.ts');
  const standard = selectLifecycleCompositionCases().selectedCases.map(row => row.name);
  const longer = selectLifecycleCompositionCases('long-e2e').selectedCases.map(row => row.name);
  const all = selectLifecycleCompositionCases('all').selectedCases.map(row => row.name);
  assert.deepEqual(longer, ['continues-incomplete-task']);
  assert.ok(standard.every(name => !longer.includes(name)));
  assert.deepEqual([...standard, ...longer].sort(), all.sort());
  assert.equal(selectLifecycleCompositionCases(undefined, longer).selectedCases.length, 1);
  assert.throws(() => selectLifecycleCompositionCases('standard', longer));
});
