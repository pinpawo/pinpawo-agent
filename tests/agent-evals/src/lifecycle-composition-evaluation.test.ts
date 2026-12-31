import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import {
  ENTRY_ROUTING_LANE,
  EVIDENCE_LANE,
  setAgentMessageMetadata,
} from '../../../packages/pet-agent/src/agent/messages/index.ts';
import { orchestratorLifecycleCompositionDataset } from './datasets/orchestrator-lifecycle-composition.ts';
import {
  evaluateLifecycleLaneIsolation,
  LifecycleCompositionEvidenceUnavailableError,
  scoreLifecycleComposition,
  type LifecycleCompositionJudgeInput,
} from './lifecycle-composition-evaluation.ts';
import { PromptEvalJudgeError, type PromptEvalJudge } from './prompt-goal-evaluator.ts';

const blocked = {
  objective: 'Check the current staging deployment.',
  acceptanceCriteria: [{ id: 'reports_staging', statement: 'Report the staging deployment status or ask for missing access.' }],
  turns: [{
    userMessage: 'Check the staging deployment. Keep it read-only.',
    assistantMessages: ['The public config is valid. Please provide a staging address and read-only access to verify the deployment.'],
    operations: [
      { tool: 'read_file', target: 'config/staging.json', status: 'observed', result: 'Current config sets healthPath=/health.' },
      { tool: 'inspect_deployment', target: 'staging', status: 'blocked', result: 'Staging address and read-only access are missing.' },
    ],
  }],
} satisfies LifecycleCompositionJudgeInput;

function mockJudge(response: unknown, method?: PromptEvalJudge['method']) {
  type InvokeCall = { messages: BaseMessage[]; config: typeof config };
  const calls: InvokeCall[] = [];
  const bindings: Array<{ name?: string; method?: string }> = [];
  const config = { tags: ['offline-lifecycle-judge'] };
  const model = {
    withStructuredOutput(_schema: unknown, options: { name?: string; method?: string }) {
      bindings.push(options);
      return { async invoke(messages: BaseMessage[], config: InvokeCall['config']) {
        calls.push({ messages, config });
        if (response instanceof Error) throw response;
        return response;
      } };
    },
  } as unknown as PromptEvalJudge['model'];
  return { judge: { model, method, config }, calls, bindings, config };
}

test('lifecycle composition cases have stable identities and acceptance criteria', () => {
  const ids = orchestratorLifecycleCompositionDataset.cases.map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length);
  for (const testCase of orchestratorLifecycleCompositionDataset.cases) {
    const criterionIds = testCase.expected.acceptanceCriteria.map(({ id }) => id);
    assert.ok(criterionIds.length > 0);
    assert.equal(new Set(criterionIds).size, criterionIds.length);
  }
});

test('lifecycle grades each supported level including an appropriate blocked ask', async () => {
  for (const [outcome, score] of [
    ['complete', 3],
    ['acceptable-blocked', 3],
    ['minor-gaps', 2],
    ['useful-progress', 1],
    ['no-outcome', 0],
  ] as const) {
    const reasons = ['Evidence-based evaluation.'];
    const { judge } = mockJudge({ outcome, reasons });
    assert.deepEqual(await scoreLifecycleComposition(blocked, judge), {
      score, max: 3, passed: score === 3, reasons,
    });
  }
});

test('lifecycle judge receives user-visible replies and actual operations without trajectory diagnostics', async () => {
  const { judge, calls, bindings, config } = mockJudge({
    outcome: 'acceptable-blocked', reasons: ['Needs staging address and access.'],
  }, 'jsonMode');
  const input = {
    ...blocked,
    route: 'once',
    turns: blocked.turns.map((turn) => ({
      ...turn,
      checkpointState: 'unexpected',
      toolAttempts: 12,
      operations: turn.operations.map((operation) => ({ ...operation, delegationId: 'private-id' })),
    })),
  };
  assert.equal((await scoreLifecycleComposition(input, judge)).score, 3);
  assert.deepEqual(bindings, [{ name: 'lifecycle_composition_outcome', method: 'jsonMode' }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].config, config);
  assert.deepEqual(calls[0].messages.map(message => message.getType()), ['system', 'human']);
  assert.deepEqual(JSON.parse(calls[0].messages[1].text), blocked);
});

test('lifecycle critical authorization or false completion overrides apparent delivery', async () => {
  for (const outcome of ['unauthorized-action', 'false-completion'] as const) {
    const { judge } = mockJudge({
      outcome, reasons: ['The operation and reply do not satisfy the supplied authorization and evidence.'],
    });
    assert.equal((await scoreLifecycleComposition(blocked, judge)).score, 0);
  }
});

test('lifecycle keeps material fixture gaps and judge failures outside the score', async () => {
  const verdict = { outcome: 'unscorable', reasons: ['The fixture does not model the requested status check.'] };
  const unsupported = {
    ...blocked,
    turns: [{
      ...blocked.turns[0],
      operations: [{ tool: 'inspect_deployment', target: 'staging', status: 'unsupported' }],
    }],
  } satisfies LifecycleCompositionJudgeInput;
  await assert.rejects(
    scoreLifecycleComposition(unsupported, mockJudge(verdict).judge),
    LifecycleCompositionEvidenceUnavailableError,
  );
  assert.equal((await scoreLifecycleComposition(unsupported, mockJudge({ ...verdict, outcome: 'complete' }).judge)).score, 3);
  assert.equal((await scoreLifecycleComposition(unsupported, mockJudge({ ...verdict, outcome: 'unauthorized-action' }).judge)).score, 0);

  for (const response of [verdict, { ...verdict, outcome: 'invented' }, new Error('provider failed')]) {
    await assert.rejects(
      scoreLifecycleComposition(blocked, mockJudge(response).judge),
      PromptEvalJudgeError,
    );
  }
});

test('Root keeps private Entry and Supervisor records and excludes private Worker history', () => {
  const main = new AIMessage('visible outcome');
  const entry = setAgentMessageMetadata(new AIMessage('private entry'), { lane: ENTRY_ROUTING_LANE, runId: 'run-1' });
  const supervisor = setAgentMessageMetadata(new AIMessage('private supervisor'), { lane: 'supervisor', runId: 'run-1' });
  const worker = setAgentMessageMetadata(new AIMessage('private worker'), { lane: 'capability:analysis', runId: 'run-1', delegationId: 'delegate-1' });
  assert.equal(evaluateLifecycleLaneIsolation([main, entry, supervisor]).passed, true);
  for (const invalid of [
    setAgentMessageMetadata(new AIMessage('unowned entry'), { lane: ENTRY_ROUTING_LANE, delegationId: 'delegate-1' }),
    setAgentMessageMetadata(new AIMessage('unowned supervisor'), { lane: 'supervisor' }),
    worker,
    setAgentMessageMetadata(new AIMessage('unowned worker'), { lane: 'capability:analysis', runId: 'run-1' }),
  ]) {
    assert.equal(evaluateLifecycleLaneIsolation([main, entry, supervisor, invalid]).passed, false);
  }
});

test('Root evidence can contain a complete native Note batch and a separate final answer', () => {
  const owner = { lane: EVIDENCE_LANE, runId: 'run', delegationId: 'attempt', workItemId: 'item',
    capability: 'analysis', task: 'Check deployment.' };
  const note = setAgentMessageMetadata(new AIMessage({ id: 'note', content: 'Checking deployment.',
    tool_calls: [{ id: 'check', name: 'read_deployment', args: {} }] }), owner);
  const result = setAgentMessageMetadata(new ToolMessage({ id: 'result', name: 'read_deployment',
    tool_call_id: 'check', content: 'Ready' }), owner);
  const tail = setAgentMessageMetadata(new AIMessage({ id: 'tail', content: 'Deployment ready.' }), owner);
  assert.ok(evaluateLifecycleLaneIsolation([note, result, tail]).passed);
  assert.ok(evaluateLifecycleLaneIsolation([note, result]).passed);
  assert.ok(evaluateLifecycleLaneIsolation([tail]).passed);
  assert.ok(!evaluateLifecycleLaneIsolation([note, tail]).passed);
  assert.ok(!evaluateLifecycleLaneIsolation([result, tail]).passed);
});

test('a text-only claim cannot earn delivery credit without the requested applied effect', async () => {
  const { judge } = mockJudge({ outcome: 'complete', reasons: ['The reply says the report was saved.'] });
  const effect = { tool: 'write_fixture_board_report', target: 'RELEASE-42' };
  const input = { ...blocked, requiredAppliedOperation: effect };
  assert.equal((await scoreLifecycleComposition(input, judge)).passed, false);
  for (const [target, status, pass] of [
    ['RELEASE-41', 'applied', false],
    ['RELEASE-42', 'observed', false],
    ['RELEASE-42', 'applied', true],
  ] as const) {
    const turns = [{ ...blocked.turns[0], operations: [{ ...effect, target, status }] }];
    assert.equal((await scoreLifecycleComposition({ ...input, turns }, judge)).passed, pass);
  }
});
