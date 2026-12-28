import assert from 'node:assert/strict';
import test from 'node:test';
import type { ToolCall } from '@langchain/core/messages';
import {
  Annotation,
  Command,
  END,
  MemorySaver,
  START,
  StateGraph,
} from '@langchain/langgraph';
import { ReviewResponseResolutionError } from '../review/reviewResponseResolver';
import { ReviewInterrupt, type ReviewInterruptReview } from './reviewInterrupt';
import { buildReviewSpec, type HumanReviewInterruptPayload } from '../../../types/reviewSpec';

const toolCalls: ToolCall[] = [
  { id: 'call-1', name: 'run_shell', args: { command: 'git status' }, type: 'tool_call' },
  { id: 'call-2', name: 'run_shell', args: { command: 'git diff' }, type: 'tool_call' },
];

function reviewPayload(toolCall: ToolCall): HumanReviewInterruptPayload {
  return {
    kind: 'review',
    review: buildReviewSpec({
      id: `review-${toolCall.id}`,
      view: { kind: 'plain', body: 'Review shell command' },
      options: [
        { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
        {
          id: 'reject',
          label: 'Reject',
          decision: { type: 'reject', message: 'Do not run this command.' },
        },
        {
          id: 'respond',
          label: 'Respond',
          input: { kind: 'text', key: 'message' },
          decision: { type: 'respond', messageInputKey: 'message' },
        },
      ],
    }),
    pendingAction: {
      actionId: toolCall.id!,
      toolName: toolCall.name,
      args: toolCall.args,
    },
  };
}

function reviews(): ReviewInterruptReview[] {
  return toolCalls.map((toolCall) => ({
    toolCall,
    toolkitName: 'local',
    toolName: toolCall.name,
    input: toolCall.args,
    reviewPayload: reviewPayload(toolCall),
    authorizationMatcher: null,
  }));
}

function createReviewInterrupt() {
  return new ReviewInterrupt({ reviews: reviews() });
}

const approval = (id: number) => ({ reviewId: `review-call-${id}`, selectedOptionId: 'approve' });

test('ReviewInterrupt only returns feedback for the calls that did not get approval', async () => {
  const review = createReviewInterrupt();
  const reject = { ...approval(1), selectedOptionId: 'reject' };
  const respond = { ...approval(2), selectedOptionId: 'respond', input: { message: 'Use an alternative.' } };
  const both = await review.resume({ decisions: [reject, respond] });
  assert.deepEqual(both.authorizations, []);
  assert.deepEqual(both.feedback.map(({ toolCall, source, content }) => [toolCall.id, source, JSON.parse(content).reason]), [
    ['call-1', 'human_reject', 'Do not run this command.'],
    ['call-2', 'human_respond', respond.input.message],
  ]);
  const mixed = await review.resume({ decisions: [reject, approval(2)] });
  assert.deepEqual(mixed.feedback, both.feedback.slice(0, 1));
  assert.deepEqual(await review.resume({ decisions: [approval(1), approval(2)] }), {
    approvedOnce: reviews(), feedback: [], authorizations: [],
  });
});

test('ReviewInterrupt requires the full batch and cannot accept a run Stop as a Worker decision', async () => {
  for (const value of [
    { decisions: [approval(1)] },
    { decisions: [{ ...approval(1), selectedOptionId: 'reject' }] },
    { decisions: [approval(1), approval(1)] },
    { action: 'cancel' },
    { action: 'stop' },
  ]) {
    await assert.rejects(createReviewInterrupt().resume(value), ReviewResponseResolutionError);
  }
});

test('ReviewInterrupt re-interrupts after an invalid resume before accepting a valid decision', async () => {
  const HarnessState = Annotation.Root({
    outcome: Annotation<string | null>({
      reducer: (_current, next) => next,
      default: () => null,
    }),
  });
  const graph = new StateGraph(HarnessState)
    .addNode('review', async () => {
      const transition = await createReviewInterrupt().run();
      return { outcome: transition.feedback.length ? 'feedback' : 'approve' };
    })
    .addEdge(START, 'review')
    .addEdge('review', END)
    .compile({ checkpointer: new MemorySaver() });
  const config = { configurable: { thread_id: 'review-invalid-resume' } };

  const initial = await graph.invoke({ outcome: null }, config) as {
    __interrupt__?: Array<{ response_schema?: unknown; value?: { kind?: string; error?: string } }>;
  };
  assert.equal(initial.__interrupt__?.[0]?.value?.kind, 'review_batch');
  assert.equal(initial.__interrupt__?.[0]?.value?.error, undefined);
  assert.ok(initial.__interrupt__?.[0]?.response_schema,
    'direct graph clients receive the native resume schema');

  const invalid = await graph.invoke(
    new Command({ resume: { decisions: [] } }),
    config,
  ) as {
    __interrupt__?: Array<{
      value?: { kind?: string; error?: string };
    }>;
  };
  assert.equal(invalid.__interrupt__?.[0]?.value?.kind, 'review_batch');
  assert.equal(invalid.__interrupt__?.[0]?.value?.error, 'invalid_decision');

  const completed = await graph.invoke(new Command({
    resume: {
      decisions: toolCalls.map((toolCall) => ({
        reviewId: `review-${toolCall.id}`,
        selectedOptionId: 'approve',
      })),
    },
  }), config) as { outcome: string | null; __interrupt__?: unknown };
  assert.equal(completed.outcome, 'approve');
  assert.equal(completed.__interrupt__, undefined);
});
