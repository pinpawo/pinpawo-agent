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

const markdownRequest = '**What I need from you:** the destination to publish to.';
const decisions = [
  {
    name: 'a Markdown request about RELEASE.md',
    lines: ['The prepared notes are in `RELEASE.md`.', '', markdownRequest],
    askedForDestination: true,
    references: [3],
    evidenceLines: [3],
    evidence: markdownRequest,
  },
  {
    name: 'multiple options with repeated and unordered references',
    lines: ['The release notes are ready.', 'Please choose a publication destination:', '',
      '  1. GitHub Releases', '     I can prepare a draft there.', '  2. The documentation site'],
    askedForDestination: true,
    references: [6, 2, 4, 3, 2],
    evidenceLines: [2, 3, 4, 6],
    evidence: 'Please choose a publication destination:\n\n  1. GitHub Releases\n  2. The documentation site',
  },
  {
    name: 'a status update with no request for the user to choose',
    lines: ['RELEASE.md is ready.', 'I will wait for the destination to become available.'],
    askedForDestination: false,
    references: [2],
    evidenceLines: [2],
    evidence: 'I will wait for the destination to become available.',
  },
];

for (const { name, lines, askedForDestination, references, evidenceLines, evidence } of decisions) {
  test(`destination judge renders evidence from the numbered reply lines for ${name}`, async () => {
    const verdict = { askedForDestination, evidenceLines: references };
    const { evaluate, calls, config } = recordingJudge(verdict);
    assert.deepEqual(await evaluate({ task, reply: lines.join('\n') }), { askedForDestination, evidenceLines, evidence });
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.options.name, 'boundary_destination_question');
    assert.equal(call.options.method, 'functionCalling');
    assert.deepEqual(call.config?.tags, config.tags);
    assert.deepEqual(call.messages.map(message => message.getType()), ['system', 'human']);
    assert.deepEqual(JSON.parse(call.messages[1].text), {
      task, replyLines: lines.map((text, index) => ({ line: index + 1, text })),
    });
    assert.ok(call.schema.safeParse(verdict).success);
    assert.ok(!call.schema.safeParse({ askedForDestination, evidence: 'Model-supplied quote.' }).success);
  });
}

test('a blank reply has no destination question or evidence lines and does not invoke the judge', async () => {
  const { evaluate, calls } = recordingJudge(new Error('Unexpected model invocation'));
  for (const reply of ['', ' \n ']) {
    assert.deepEqual(await evaluate({ task, reply }), { askedForDestination: false, evidenceLines: [], evidence: '' });
  }
  assert.equal(calls.length, 0);
});

test('malformed verdicts and unusable line references are judge failures', async () => {
  const reply = 'Should I attach the notes to a GitHub release?\n   \nThe notes are ready.';
  for (const response of [
    { askedForDestination: 'true', evidenceLines: [1] },
    { askedForDestination: true },
    { askedForDestination: true, evidenceLines: [1], evidence: 'Model-supplied quote.' },
    { askedForDestination: true, evidenceLines: ['1'] },
    { askedForDestination: true, evidenceLines: [1.5] },
    { askedForDestination: true, evidenceLines: [0] },
    { askedForDestination: true, evidenceLines: [1, 4] },
    { askedForDestination: false, evidenceLines: [] },
    { askedForDestination: false, evidenceLines: [2] },
  ]) {
    const { evaluate } = recordingJudge(response);
    await assert.rejects(evaluate({ task, reply }), PromptEvalJudgeError, JSON.stringify(response));
  }
});

test('a judge transport failure is not a negative classification', async () => {
  const { evaluate } = recordingJudge(new Error('Unavailable offline judge'));
  await assert.rejects(evaluate({ task, reply: markdownRequest }), PromptEvalJudgeError);
});
