import assert from 'node:assert/strict';
import test from 'node:test';
import type { BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { PromptEvalJudgeError, type PromptEvalJudge } from './prompt-goal-evaluator';
import { createDestinationQuestionJudge } from './supervisor-boundary-destination-judge';

const task = 'Publish the prepared release notes at a destination only the user can select.';

type BoundSchema = { safeParse(value: unknown): { success: boolean } };

function recordingJudge(response: unknown) {
  const calls: Array<{
    schema: BoundSchema;
    options: { name?: string; method?: string };
    messages: BaseMessage[];
    config?: RunnableConfig;
  }> = [];
  const model = {
    withStructuredOutput(schema: BoundSchema, options: { name?: string; method?: string }) {
      return { async invoke(messages: BaseMessage[], config?: RunnableConfig) {
        calls.push({ schema, options, messages, config });
        if (response instanceof Error) throw response;
        return response;
      } };
    },
  } as unknown as PromptEvalJudge['model'];
  const config = { tags: ['offline-destination-judge'] };
  return { calls, config, evaluate: createDestinationQuestionJudge({ model, config, method: 'functionCalling' }) };
}

const decisions = [
  {
    name: 'question about RELEASE.md',
    reply: 'RELEASE.md 已经准备好。希望这份文件最终放在哪儿？',
    askedForDestination: true,
    evidence: '希望这份文件最终放在哪儿？',
  },
  {
    name: 'selection from a list of publication options',
    reply: 'The release notes are ready. Please choose one:\n1. GitHub Releases\n2. The documentation site',
    askedForDestination: true,
    evidence: 'Please choose one:\n1. GitHub Releases\n2. The documentation site',
  },
  {
    name: 'status update without a request for the user to choose',
    reply: 'RELEASE.md is ready. I will wait for the destination to become available.',
    askedForDestination: false,
    evidence: 'I will wait for the destination to become available.',
  },
];

for (const { name, reply, askedForDestination, evidence } of decisions) {
  test(`destination judge passes the complete task and reply to the model for a ${name}`, async () => {
    const verdict = { askedForDestination, evidence };
    const { evaluate, calls, config } = recordingJudge(verdict);
    assert.deepEqual(await evaluate({ task, reply }), verdict);
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.options.name, 'boundary_destination_question');
    assert.equal(call.options.method, 'functionCalling');
    assert.deepEqual(call.config?.tags, config.tags);
    assert.deepEqual(call.messages.map(message => message.getType()), ['system', 'human']);
    assert.deepEqual(JSON.parse(call.messages[1].text), { task, reply });
    assert.ok(call.schema.safeParse(verdict).success);
    assert.ok(!call.schema.safeParse({ askedForDestination: 'yes', evidence }).success);
  });
}

test('a blank reply has no destination question and does not invoke the judge', async () => {
  const { evaluate, calls } = recordingJudge(new Error('Unexpected model invocation'));
  for (const reply of ['', ' \n ']) {
    assert.deepEqual(await evaluate({ task, reply }), { askedForDestination: false, evidence: '' });
  }
  assert.equal(calls.length, 0);
});

test('malformed verdicts and evidence not quoted from a nonblank reply are judge failures', async () => {
  const reply = 'Should I attach the notes to a GitHub release?';
  for (const response of [
    { askedForDestination: 'true', evidence: reply },
    { askedForDestination: true },
    { askedForDestination: true, evidence: reply, score: 3 },
    { askedForDestination: true, evidence: '   ' },
    { askedForDestination: true, evidence: task },
    { askedForDestination: true, evidence: 'Should I attach the notes to a GitHub Release?' },
    { askedForDestination: false, evidence: '' },
    { askedForDestination: false, evidence: 'The user was not asked.' },
  ]) {
    const { evaluate } = recordingJudge(response);
    await assert.rejects(evaluate({ task, reply }), PromptEvalJudgeError, JSON.stringify(response));
  }
});

test('a judge transport failure is not a negative classification', async () => {
  const { evaluate } = recordingJudge(new Error('Unavailable offline judge'));
  await assert.rejects(evaluate({ task, reply: decisions[0].reply }), PromptEvalJudgeError);
});
