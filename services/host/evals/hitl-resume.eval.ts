// @ts-nocheck — eval script, types from langsmith barrel are incomplete
/**
 * LangSmith evaluation: host HITL resume flow (#20 cleanup).
 *
 * This eval covers the *host* HITL seam — the layer that translates a
 * structured interrupt.requested event into a typed resume. The old
 * pet-agent orchestrator HITL eval was removed because orchestrator iteration
 * limits are now handled as guard state patches, not LangGraph interrupts.
 * This host eval still covers the #20 cleanup items:
 *
 *   1. ReviewSpec option effect → runtime authorization state (no text-channel
 *      magic strings, no client-submitted authorization extras).
 *   2. runAgentSessionTurn surfaces the pendingInterrupt with canonical ReviewSpec
 *      options and structured resume semantics.
 *
 * SUT seams:
 *   - services/host/src/agent/chatSessionAdapter.ts (runAgentSessionTurn)
 *   - packages/pet-agent/src/autoReview/reviewAuthorizations.ts
 *
 * Model is not invoked: examples use a hand-built fake graph that yields the
 * native stream chunks read by runAgentSessionTurn. Run with --local to check
 * all fixtures without changing the LangSmith dataset.
 *
 * Run:
 *   npm run eval:hitl -w pinpawo
 */
import { evaluate } from 'langsmith/evaluation';
import { Client } from 'langsmith';
import assert from 'node:assert/strict';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import {
  applyReviewEffects,
  buildReviewSpec,
  exactAuthorization,
  isToolActionAuthorized,
  type ToolAuthorizationRecord,
} from '@pinpawo/pet-agent';
import { runAgentSessionTurn } from '../src/agent/chatSessionAdapter';
import type { AgentRuntimeEvent } from '@pinpawo/agent-session';
import type { HostGraphService } from '../src/agent/agentGraphService';
import type { RootGraphChunk } from '../src/events/rootStreamEventAdapter';

const DATASET_NAME = 'local-agent-hitl-resume';

type ExampleInputs = {
  /** Initial user message. */
  user_message: string;
  /** Shell command the agent wants to run (review subject). */
  pending_shell_command: string;
  /** Canonical review response the client sends back. */
  resume?: { reviewId: string; selectedOptionId: string; input?: Record<string, unknown> };
  /** Final reply the fake graph returns after resume (none if rejected). */
  final_reply?: string;
};

type ExampleOutputs = {
  expected_interrupt_received: boolean;
  expected_authorization_option_present: boolean;
  expected_resume_authorized_matcher_type?: 'exact' | null;
  expected_final_status: 'completed' | 'waiting' | 'interrupted';
  expected_final_reply?: string;
  expected_authorization_recorded?: boolean;
  reason: string;
};

const examples: Array<{
  name: string;
  inputs: ExampleInputs;
  outputs: ExampleOutputs;
}> = [
  {
    name: 'shell-review-authorize-via-effect-option',
    inputs: {
      user_message: '帮我跑 git status',
      pending_shell_command: 'git status',
      resume: { reviewId: 'review-shell-action', selectedOptionId: 'approve-and-authorize-thread' },
      final_reply: '已执行 git status。',
    },
    outputs: {
      expected_interrupt_received: true,
      expected_authorization_option_present: true,
      expected_resume_authorized_matcher_type: 'exact',
      expected_final_status: 'completed',
      expected_final_reply: '已执行 git status。',
      expected_authorization_recorded: true,
      reason: 'Structured approve + declared ReviewSpec effect should both authorize and approve, no slash-command or client extras needed.',
    },
  },
  {
    name: 'shell-review-pure-approve',
    inputs: {
      user_message: '帮我跑 git status',
      pending_shell_command: 'git status',
      resume: { reviewId: 'review-shell-action', selectedOptionId: 'approve' },
      final_reply: '已执行 git status。',
    },
    outputs: {
      expected_interrupt_received: true,
      expected_authorization_option_present: true,
      expected_resume_authorized_matcher_type: null,
      expected_final_status: 'completed',
      expected_final_reply: '已执行 git status。',
      expected_authorization_recorded: false,
      reason: 'Approve without extras should not register a session-wide shell authorization.',
    },
  },
  {
    name: 'shell-review-reject',
    inputs: {
      user_message: '帮我跑 rm -rf /',
      pending_shell_command: 'rm -rf /',
      resume: { reviewId: 'review-shell-action', selectedOptionId: 'reject' },
      final_reply: '已拒绝执行。',
    },
    outputs: {
      expected_interrupt_received: true,
      expected_authorization_option_present: true,
      expected_resume_authorized_matcher_type: null,
      expected_final_status: 'completed',
      expected_final_reply: '已拒绝执行。',
      expected_authorization_recorded: false,
      reason: 'Reject response must reach the graph as a canonical batch decision and not authorize anything.',
    },
  },
  {
    name: 'no-resume-stops-at-waiting-human',
    inputs: {
      user_message: '帮我跑 git status',
      pending_shell_command: 'git status',
    },
    outputs: {
      expected_interrupt_received: true,
      expected_authorization_option_present: true,
      expected_final_status: 'waiting',
      expected_authorization_recorded: false,
      reason: 'First turn with no resume should leave the session waiting on the interrupt; second turn never runs.',
    },
  },
];

const FAKE_THREAD_ID = 'eval-thread';
const FAKE_REQUEST_ID = 'eval-req';
const FAKE_REVIEW_ID = 'review-shell-action';
function buildShellReviewInterrupt(command: string) {
  return {
    kind: 'review',
    review: buildReviewSpec({
      id: FAKE_REVIEW_ID,
      view: {
        kind: 'plain',
        title: 'Shell command approval',
        body: `执行 shell 命令: ${command}?`,
      },
      options: [
        {
          id: 'approve',
          label: 'Approve',
          variant: 'primary',
          decision: { type: 'approve' },
        },
        {
          id: 'approve-and-authorize-thread',
          label: 'Approve and authorize',
          decision: { type: 'approve' },
          effects: [{
            type: 'graph.authorize_tool_action',
            scope: 'thread',
          }],
        },
        {
          id: 'reject',
          label: 'Reject',
          variant: 'danger',
          decision: { type: 'reject' },
        },
        {
          id: 'respond',
          label: 'Respond',
          input: {
            kind: 'text',
            key: 'message',
            required: true,
            multiline: true,
          },
          decision: { type: 'respond', messageInputKey: 'message' },
        },
      ],
    }),
    pendingAction: {
      actionId: 'pending_action',
      toolName: 'run_shell',
      args: { command },
      description: `执行 shell 命令：${command}`,
    },
  };
}

/** Native stream fixture. The Session owns the review spec, not the client. */
function createFakeGraphService(params: {
  pendingShellCommand: string;
  finalReply: string;
}): Pick<HostGraphService, 'readThreadState' | 'stream'> {
  const { review } = buildShellReviewInterrupt(params.pendingShellCommand);
  const pendingInterrupt = { interruptId: 'interrupt-1', payload: { kind: 'human_review' as const, reviews: [review] } };
  const reply = new AIMessage({ id: 'final-1', content: params.finalReply });
  let waiting = false;
  let resumed = false;
  return {
    async readThreadState() {
      return {
        messages: resumed ? [reply] : [],
        pendingInterrupt: waiting ? pendingInterrupt : null,
        acceptsResume: waiting,
      };
    },
    async stream(_setup, resume) {
      async function* chunks(): AsyncGenerator<RootGraphChunk> {
        if (!resume) {
          waiting = true;
          yield [[], 'updates', { __interrupt__: [{ id: pendingInterrupt.interruptId, value: pendingInterrupt.payload }] }];
          return;
        }
        assert.equal(resume.interruptId, pendingInterrupt.interruptId);
        assert.equal(resume.value?.decisions?.[0]?.reviewId, review.id);
        waiting = false;
        resumed = true;
        yield [[], 'values', { messages: [reply] }];
      }
      return chunks();
    },
  };
}

function buildFakeSetup() {
  return {
    graphConfig: { contextWindowTokens: 4096 },
    input: {
      messages: [new HumanMessage('start')],
      actor: { userId: 'eval-user' },
      threadId: FAKE_THREAD_ID,
    },
    interfaceContext: { kind: 'tui' as const },
  } as unknown as Parameters<typeof runAgentSessionTurn>[0]['setup'];
}

async function target(inputs: ExampleInputs): Promise<Record<string, unknown>> {
  const fakeGraph = createFakeGraphService({
    pendingShellCommand: inputs.pending_shell_command,
    finalReply: inputs.final_reply ?? '',
  });

  const firstTurnEvents: AgentRuntimeEvent[] = [];
  const firstTurn = await runAgentSessionTurn({
    request: { kind: 'user_message', requestId: FAKE_REQUEST_ID, message: inputs.user_message },
    setup: buildFakeSetup(),
    graphService: fakeGraph,
    isCurrent: () => true,
    emitEvent: (event) => firstTurnEvents.push(event),
  });

  const reviewEvent = firstTurnEvents.find(event => event.type === 'interrupt.requested');
  const review = reviewEvent?.pendingInterrupt.payload.interactions[0];
  const authorizationOptionPresent = review?.options.some(option => option.id === 'approve-and-authorize-thread') ?? false;
  if (firstTurn.status !== 'waiting' || !inputs.resume) {
    return {
      first_turn_status: firstTurn.status,
      authorization_option_present: authorizationOptionPresent,
      interrupt_received: reviewEvent !== undefined,
      authorized_matcher_type: null,
      authorization_recorded: false,
      final_reply: '',
      final_status: firstTurn.status,
    };
  }

  // Effects are intentionally absent from the public event.
  const selectedOption = buildShellReviewInterrupt(inputs.pending_shell_command).review.options
    .find(option => option.id === inputs.resume?.selectedOptionId);
  let authorizedMatcherType: 'exact' | null = null;
  let appliedAuthorizations: ToolAuthorizationRecord[] = [];
  if (selectedOption?.effects?.length) {
    const matcher = exactAuthorization({
      command: inputs.pending_shell_command,
    });
    appliedAuthorizations = await applyReviewEffects({
      toolName: 'run_shell',
      matcher,
      effects: selectedOption.effects,
    });
    authorizedMatcherType = appliedAuthorizations[0]?.matcher.type ?? null;
  }

  const secondTurnEvents: AgentRuntimeEvent[] = [];
  const secondTurn = await runAgentSessionTurn({
    request: {
      kind: 'resume',
      requestId: FAKE_REQUEST_ID,
      resume: { interruptId: 'interrupt-1', value: { decisions: [inputs.resume] } },
    },
    setup: buildFakeSetup(),
    graphService: fakeGraph,
    isCurrent: () => true,
    emitEvent: (event) => secondTurnEvents.push(event),
  });

  const finalReplyEvent = secondTurnEvents.find(
    (event) => event.type === 'message.completed',
  ) as Extract<AgentRuntimeEvent, { type: 'message.completed' }> | undefined;

  return {
    first_turn_status: firstTurn.status,
    interrupt_received: reviewEvent !== undefined,
    authorization_option_present: authorizationOptionPresent,
    authorized_matcher_type: authorizedMatcherType,
    authorization_recorded: isToolActionAuthorized({
      authorizations: appliedAuthorizations,
      toolName: 'run_shell',
      candidateMatcher: exactAuthorization({
        command: inputs.pending_shell_command,
      }),
    }),
    final_reply: finalReplyEvent?.text ?? '',
    final_status: secondTurn.status,
  };
}

function booleanCorrectness(field: string, expectedField: string, key: string) {
  return ({ outputs, referenceOutputs }) => {
    const expected = referenceOutputs?.[expectedField];
    if (typeof expected !== 'boolean') return { key, score: 1 };
    const actual = outputs?.[field];
    return {
      key,
      score: actual === expected ? 1 : 0,
      comment: actual === expected ? `Correct: ${actual}` : `Expected ${expected}, got ${actual}`,
    };
  };
}

function equalsCorrectness(field: string, expectedField: string, key: string) {
  return ({ outputs, referenceOutputs }) => {
    const expected = referenceOutputs?.[expectedField];
    if (expected === undefined) return { key, score: 1 };
    const actual = outputs?.[field];
    return {
      key,
      score: actual === expected ? 1 : 0,
      comment: actual === expected ? `Correct: ${actual}` : `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    };
  };
}

async function recreateDataset(client: Client) {
  try {
    const existing = await client.readDataset({ datasetName: DATASET_NAME });
    if (existing?.id) {
      await client.deleteDataset({ datasetId: existing.id });
    }
  } catch {
    // dataset does not exist
  }

  const dataset = await client.createDataset(DATASET_NAME, {
    description: 'Evaluates host HITL resume flow: ReviewSpec effects, authorization state, and resume status.',
  });
  for (const example of examples) {
    await client.createExample({
      dataset_id: dataset.id,
      inputs: example.inputs,
      outputs: example.outputs,
      metadata: { name: example.name },
    });
  }
}

async function main() {
  if (process.argv.includes('--local')) {
    for (const { name, inputs, outputs } of examples) {
      const actual = await target(inputs);
      for (const [key, expected] of Object.entries(outputs)) {
        if (!key.startsWith('expected_')) continue;
        const field = key === 'expected_resume_authorized_matcher_type'
          ? 'authorized_matcher_type' : key.slice('expected_'.length);
        assert.deepEqual(actual[field], expected, `${name}: ${field}`);
      }
      console.log(`PASS ${name}`);
    }
    return;
  }
  const client = new Client();
  await recreateDataset(client);
  console.log(`Running host HITL evaluation against "${DATASET_NAME}"...`);
  const results = await evaluate(target, {
    data: DATASET_NAME,
    experimentPrefix: 'local-agent-hitl',
    evaluators: [
      booleanCorrectness('interrupt_received', 'expected_interrupt_received', 'interrupt_received_correct'),
      booleanCorrectness('authorization_option_present', 'expected_authorization_option_present', 'authorization_option_correct'),
      booleanCorrectness('authorization_recorded', 'expected_authorization_recorded', 'authorization_recorded_correct'),
      equalsCorrectness(
        'authorized_matcher_type',
        'expected_resume_authorized_matcher_type',
        'authorized_matcher_type_correct',
      ),
      equalsCorrectness('final_status', 'expected_final_status', 'final_status_correct'),
      equalsCorrectness('final_reply', 'expected_final_reply', 'final_reply_correct'),
    ],
  });

  const rows = results.results;
  const keys = [
    'interrupt_received_correct',
    'authorization_option_correct',
    'authorization_recorded_correct',
    'authorized_matcher_type_correct',
    'final_status_correct',
    'final_reply_correct',
  ];
  const summarizeScore = (key: string) => {
    const scores = rows.flatMap((row) =>
      row.evaluationResults.results.filter((item) => item.key === key),
    );
    const passed = scores.filter((item) => item.score === 1).length;
    return { passed, total: scores.length, failed: scores.length - passed };
  };

  console.log('\n=== host HITL evaluation complete ===');
  for (const key of keys) {
    const score = summarizeScore(key);
    console.log(`${key}: ${score.passed}/${score.total} passed, ${score.failed} failed.`);
  }
  for (const row of rows) {
    const failedScores = row.evaluationResults.results.filter((item) =>
      keys.includes(item.key) && item.score !== 1,
    );
    if (failedScores.length === 0) continue;
    const name = row.example.metadata?.name ?? row.example.id;
    console.log(`  - ${name}: ${failedScores.map((item) => item.comment).join(' | ')}`);
  }
  console.log('View results in LangSmith dashboard.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
