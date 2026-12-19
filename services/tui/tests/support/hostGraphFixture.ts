import assert from 'node:assert/strict';
import {
  AIMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import type { ReviewSpec } from '@pinpawo/pet-agent';
import type {
  AgentChannelSetup,
} from '../../../host/src/agent/agentChannel';
import type {
  InterruptResume,
  HostGraphService,
  HostGraphEventStream,
} from '../../../host/src/agent/agentGraphService';

export const ASSISTANT_MESSAGE = '# Result\n\nThe **host transport** is aligned.';
export const INTERRUPT_MESSAGE = 'Start a long host task.';
export const INTERRUPT_PARTIAL = 'Partial host output.';
export const REVIEW_APPROVE_MESSAGE = 'Request an approved host action.';
export const REVIEW_CANCEL_MESSAGE = 'Request a cancelled host action.';
export const REVIEW_APPROVED_REPLY = 'Approved host action.';
export const REVIEW_REJECTED_REPLY = 'Rejected host action.';
export const REVIEW_CONTINUE_GUIDANCE =
  'Continue the suspended host action with the new constraints.';
export const ERROR_MESSAGE = 'Trigger a deterministic host failure.';
export const ERROR_PARTIAL = 'Partial output before failure.';
export const GRAPH_ERROR = 'deterministic graph failure';

export const REVIEW_SPEC = {
  id: 'tool-review:host_fixture:call-1',
  schemaVersion: 1,
  view: {
    kind: 'plain',
    title: 'Host fixture action',
    body: 'Allow the deterministic host fixture to continue?',
  },
  options: [{
    id: 'approve',
    label: 'Approve',
    decision: { type: 'approve' },
  }, {
    id: 'reject',
    label: 'Reject',
    variant: 'danger',
    decision: { type: 'reject', message: 'Cancelled by user.' },
  }],
} satisfies ReviewSpec;

export function createHostGraphFixture() {
  const messagesByThread = new Map<string, BaseMessage[]>();
  const pendingInterrupts = new Map<string, {
    interruptId: string;
    review: ReviewSpec;
  }>();
  const reviewResumes: unknown[] = [];
  const cancelledReviews: string[] = [];
  let inputMessages: BaseMessage[] = [];
  let observedInterrupt = false;
  let streams = 0;
  async function readThreadState(setup: AgentChannelSetup) {
    const threadKey = readThreadKey(setup);
    const pendingInterrupt = pendingInterrupts.get(threadKey) ?? null;
    return {
      messages: messagesByThread.get(threadKey) ?? [],
      pendingInterrupt: pendingInterrupt
        ? {
            interruptId: pendingInterrupt.interruptId,
            payload: {
              kind: 'human_review' as const,
              reviews: [pendingInterrupt.review],
            },
          }
        : null,
      acceptsResume:
        pendingInterrupt !== null,
    };
  }
  const service = {
    readThreadState,
    async endRun(setup: AgentChannelSetup) {
      const threadKey = readThreadKey(setup);
      const pending = pendingInterrupts.get(threadKey);
      if (pending) {
        cancelledReviews.push(pending.interruptId);
        pendingInterrupts.delete(threadKey);
        return null;
      }
      assert.ok(setup.input.signal?.aborted, 'stop only after cancellation was requested');
      assert.ok(observedInterrupt, 'the native stream must drain before settlement');
      return null;
    },
    async settleAbortedRun(setup: AgentChannelSetup) {
      return (await readThreadState(setup)).pendingInterrupt;
    },
    stream(setup: AgentChannelSetup, resume?: InterruptResume) {
      streams += 1;
      const threadKey = readThreadKey(setup);
      if (resume) {
        const pendingInterrupt = pendingInterrupts.get(threadKey);
        assert.ok(pendingInterrupt, 'expected a pending review before graph resume');
        assert.equal(
          resume.interruptId,
          pendingInterrupt.interruptId,
          'a resume must name the interrupt it answers',
        );
        reviewResumes.push({ [resume.interruptId]: resume.value });
        pendingInterrupts.delete(threadKey);
        const selectedOptionId = readSelectedOptionId(resume.value);
        const reply = selectedOptionId === 'approve' ? REVIEW_APPROVED_REPLY : REVIEW_REJECTED_REPLY;
        const finalReply = new AIMessage({
          content: reply,
          usage_metadata: {
            input_tokens: 3,
            output_tokens: 2,
            total_tokens: 5,
          },
        });
        finalReply.id = `assistant-review-${selectedOptionId}`;
        const messages = [
          ...(messagesByThread.get(threadKey) ?? []),
          finalReply,
        ];
        messagesByThread.set(threadKey, messages);
        return assistantReplyStream(finalReply, messages);
      }

      inputMessages = [...setup.input.messages];
      const inputText = inputMessages.at(-1)?.content;
      const accumulatedInput = [
        ...(messagesByThread.get(threadKey) ?? []),
        ...inputMessages,
      ];
      if (
        typeof inputText === 'string'
        && (
          inputText.includes(REVIEW_APPROVE_MESSAGE)
          || inputText.includes(REVIEW_CANCEL_MESSAGE)
        )
      ) {
        const interruptId = inputText.includes(REVIEW_APPROVE_MESSAGE)
          ? 'review-interrupt-approve'
          : 'review-interrupt-cancel';
        messagesByThread.set(threadKey, accumulatedInput);
        pendingInterrupts.set(threadKey, {
          interruptId,
          review: REVIEW_SPEC,
        });
        return reviewInterruptStream({
          interruptId,
          review: REVIEW_SPEC,
        });
      }
      if (typeof inputText === 'string' && inputText.includes(ERROR_MESSAGE)) {
        messagesByThread.set(threadKey, accumulatedInput);
        return (async function* () {
          yield rootValues(accumulatedInput, 'fixture-error');
          const partial = new AIMessage({ id: 'assistant-error', content: ERROR_PARTIAL,
            additional_kwargs: { pinpawo: { runId: 'fixture-error' } } });
          yield [[], 'updates', { runSupervisor: { messages: [partial] } }];
          yield rootValues([...accumulatedInput, partial], 'fixture-error');
          throw new Error(GRAPH_ERROR);
        })();
      }
      if (typeof inputText === 'string' && inputText.includes(INTERRUPT_MESSAGE)) {
        messagesByThread.set(threadKey, accumulatedInput);
        return (async function* () {
          yield rootValues(accumulatedInput, 'fixture-interrupt');
          const partial = new AIMessage({ id: 'assistant-interrupt', content: INTERRUPT_PARTIAL,
            additional_kwargs: { pinpawo: { runId: 'fixture-interrupt' } } });
          yield [[], 'updates', { runSupervisor: { messages: [partial] } }];
          yield rootValues([...accumulatedInput, partial], 'fixture-interrupt');
          await waitForAbort(setup.input.signal);
          observedInterrupt = true;
          yield rootValues(inputMessages);
        })();
      }

      const finalReply = new AIMessage({
        content: ASSISTANT_MESSAGE,
        usage_metadata: {
          input_tokens: 20,
          output_tokens: 8,
          total_tokens: 28,
        },
      });
      finalReply.id = `assistant-final-${streams}`;
      const messages = [...accumulatedInput, finalReply];
      messagesByThread.set(threadKey, messages);
      return (async function* (): HostGraphEventStream {
        const child = ['capability:host'];
        const tools = [...child, 'tools:read'];
        const operation = { toolCallId: 'operation-1', name: 'read_fixture' };
        yield rootValues(accumulatedInput, 'fixture-final');
        yield [tools, 'tools', { event: 'on_tool_start', ...operation, input: { path: 'services/tui' } }];
        yield [child, 'updates', { model_request: { messages: [new AIMessage({ id: 'subagent-1', content: 'Found transport evidence.' })] } }];
        yield [tools, 'tools', { event: 'on_tool_end', ...operation, output: 'host output' }];
        finalReply.additional_kwargs.pinpawo = { runId: 'fixture-final' };
        yield [[], 'updates', { runSupervisor: { messages: [finalReply] } }];
        yield rootValues(messages, 'fixture-final');
      })();
    },
  } as unknown as HostGraphService;

  return {
    service,
    inputMessages: () => inputMessages,
    interruptObserved: () => observedInterrupt,
    reviewResumes: () => reviewResumes,
    cancelledReviews: () => cancelledReviews,
    streamCount: () => streams,
  };
}

async function* reviewInterruptStream(pending: {
  interruptId: string;
  review: ReviewSpec;
}): HostGraphEventStream {
  yield [[], 'updates', {
    __interrupt__: [{ id: pending.interruptId, value: { kind: 'review', review: pending.review } }],
  }];
}

async function* assistantReplyStream(reply: AIMessage, messages: BaseMessage[]): HostGraphEventStream {
  const runId = 'fixture-review';
  reply.additional_kwargs.pinpawo = { runId };
  yield rootValues(messages.slice(0, -1), runId);
  yield [[], 'updates', { runSupervisor: { messages: [reply] } }];
  yield rootValues(messages, runId);
}

function rootValues(messages: BaseMessage[], runId?: string): [string[], 'values', unknown] {
  return [[], 'values', { messages, runId }];
}

function readSelectedOptionId(resolution: unknown) {
  assert.ok(resolution && typeof resolution === 'object');
  const decisions = (resolution as { decisions?: unknown }).decisions;
  assert.ok(Array.isArray(decisions));
  const selectedOptionId = (
    decisions[0] as { selectedOptionId?: unknown } | undefined
  )?.selectedOptionId;
  assert.ok(
    selectedOptionId === 'approve' || selectedOptionId === 'reject',
    'expected a canonical review decision',
  );
  return selectedOptionId;
}

function readThreadKey(setup: AgentChannelSetup) {
  assert.ok(setup.input.threadId, 'Host fixture requires a thread ID');
  return setup.input.threadId;
}

async function waitForAbort(signal: AbortSignal | undefined) {
  assert.ok(signal, 'expected production chat handler to attach an abort signal');
  if (signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}
