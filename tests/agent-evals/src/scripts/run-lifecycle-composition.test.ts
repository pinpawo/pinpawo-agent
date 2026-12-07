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
    toolCall('submit_work', { source: 'plan', tasks: [{ capability: 'workspace_analysis', objective }] }, 'plan'),
    new AIMessage({ content: dispatchText, tool_calls: [{ name: 'delegate_capability', args: {}, id: 'delegate' }] }),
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
    return { outcome: 'acceptable-blocked', criticalFailure: 'none', reasons: ['The requested parameters are unavailable.'] };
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
