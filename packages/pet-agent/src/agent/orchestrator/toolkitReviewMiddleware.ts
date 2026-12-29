import { isDeepStrictEqual } from 'node:util';
import { AIMessage, ToolMessage, type BaseMessage, type ToolCall } from '@langchain/core/messages';
import { task } from '@langchain/langgraph';
import { createMiddleware, type AnyAgentMiddleware } from 'langchain';
import { z } from 'zod';
import type {
  AgentToolkit,
  ModelInputModality,
  ToolReviewPolicy,
  ToolOperationMetadata,
} from '../../types/toolkit';
import type { AgentModels } from '../../types/agent';
import { subagentRuntimeContextSchema } from '../../subagent/runtimeContext';
import {
  exactAuthorization,
  mergeToolAuthorizations,
  readToolAuthorizationRecord,
  toolAuthorizationMatcherKey,
  type ToolAuthorizationRecord,
  type ToolAuthorizationMatcher,
} from '../../autoReview/reviewAuthorizations';
import { reviewViewToText, type ReviewSpec, type HumanReviewInterruptPayload } from '../../types/reviewSpec';
import {
  GLOBAL_REVIEW_POLICY_MODE,
  GLOBAL_REVIEW_POLICY_RESOLUTION,
  GLOBAL_REVIEW_POLICY_RUNTIME_EVENT,
  resolveGlobalReviewBatchPolicy,
  type GlobalReviewPolicyBatchItem,
  type GlobalReviewPolicyResolution,
} from './review/globalReviewPolicy';
import { ReviewInterrupt, type ReviewInterruptReview } from './interrupt';
import {
  automaticGrants,
  checkToolAuthorization,
  recordToolAuthorizations,
  type ReviewAuthorizationContext,
} from './runtime/authorization';

export type ToolkitReviewRuntimeContext = ReviewAuthorizationContext & {
  models: AgentModels;
  /** Input modalities the active model profile accepts. */
  modelInputModalities?: readonly ModelInputModality[];
  messages: BaseMessage[];
  reviewContext?: {
    task?: string | null;
    workdir?: string | null;
  };
  authorizationGeneration?: string;
  /** Exact actions already refused during this run, including other delegations. */
  rejectedActionKeys?: readonly string[];
};

function actionKey(toolkitName: string, call: ToolCall) {
  return toolAuthorizationMatcherKey(exactAuthorization([toolkitName, call.name, call.args]));
}

const blockedToolGuidance = {
  human_respond: 'Treat the user response as new task guidance. Do not retry this action.',
  human_reject: 'Respect the rejection. Do not retry this action.',
  review_unavailable: 'This action requires human authorization that is unavailable. Do not retry. Explain the constraint or use an allowed alternative.',
  previously_declined: 'Do not retry this action. Explain the constraint or use an allowed alternative.',
  policy_block: 'Do not retry this action. Explain the constraint or use an allowed alternative.',
};

function blockedTool(call: ToolCall, toolkitName: string, source: keyof typeof blockedToolGuidance, reason: string) {
  return new ToolMessage({
    name: call.name,
    tool_call_id: call.id!,
    status: 'error',
    content: JSON.stringify({
      ok: false, cancelled: true, source, toolName: call.name, toolkitName, reason,
      input: call.args, retryable: false, guidance: blockedToolGuidance[source],
    }),
  });
}

function reviewCapabilitiesForGlobalPolicy(ctx: ToolkitReviewRuntimeContext) {
  const mode = ctx.globalReviewPolicy?.mode;
  if (mode !== GLOBAL_REVIEW_POLICY_MODE.AUTO_AUTHORIZATION && mode !== GLOBAL_REVIEW_POLICY_MODE.CUSTOM) {
    return ctx.reviewCapabilities;
  }
  // These modes can assess a proposal first, even when the Host cannot ask a human.
  return { sessionAuthorization: false, ...ctx.reviewCapabilities, humanReview: true };
}

function globalReviewPolicyAuthorizedEventName(mode: string | undefined) {
  if (mode === GLOBAL_REVIEW_POLICY_MODE.AUTO_AUTHORIZATION) {
    return GLOBAL_REVIEW_POLICY_RUNTIME_EVENT.AUTO_AUTHORIZED;
  }
  if (mode === GLOBAL_REVIEW_POLICY_MODE.CUSTOM) {
    return GLOBAL_REVIEW_POLICY_RUNTIME_EVENT.CUSTOM_AUTHORIZED;
  }
  return null;
}

function isToolkitReviewBlock(value: unknown): value is { type: 'block'; reason: string } {
  return Boolean(
    value
    && typeof value === 'object'
    && (value as { type?: unknown }).type === 'block'
    && typeof (value as { reason?: unknown }).reason === 'string',
  );
}

function inputToActionArgs(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input)
    ? { ...(input as Record<string, unknown>) }
    : { input };
}

function buildHumanReviewInterruptPayload(toolCall: ToolCall, review: ReviewSpec): HumanReviewInterruptPayload {
  const actionId = toolCall.id!;
  const id = `tool-review:${toolCall.name}:${actionId}`;
  const prompt = [review.view.title, reviewViewToText(review.view)]
    .filter((item): item is string => Boolean(item && item.trim())).join('\n');
  return {
    kind: 'review',
    review: review.id === id ? review : { ...review, id },
    pendingAction: {
      actionId,
      toolName: toolCall.name,
      args: inputToActionArgs(toolCall.args),
      ...(prompt ? { description: prompt.split('\n')[0] } : {}),
    },
  };
}

export type ToolkitReviewBinding = {
  toolkit: AgentToolkit;
  toolName: string;
  reviewPolicy: ToolReviewPolicy;
  operation?: ToolOperationMetadata;
};

type ReviewCall = { toolCall: ToolCall; binding: ToolkitReviewBinding };

type PreparedToolkitReview = GlobalReviewPolicyBatchItem & {
  toolCall: ToolCall;
  reviewPolicy: ToolReviewPolicy;
  reviewPayload: HumanReviewInterruptPayload;
  authorizationMatcher: ToolAuthorizationMatcher | null;
};

const refusalsSchema = z.object({ runId: z.string(), keys: z.array(z.string()) });
const ToolkitReviewStateSchema = z.object({
  toolkitReviewRefusals: refusalsSchema.optional(),
  toolkitReviewGrants: z.object({
    runId: z.string(),
    delegationId: z.string(),
    generation: z.string(),
    records: z.array(z.custom<ToolAuthorizationRecord>(value => !!readToolAuthorizationRecord(value))),
  }).nullish(),
});

export function readRejectedActionKeys(state: Readonly<Record<string, unknown>>, runId: string): string[] {
  const refusals = refusalsSchema.optional().parse(state.toolkitReviewRefusals);
  return refusals?.runId === runId ? refusals.keys : [];
}

async function prepareToolkitToolReview(params: {
  binding: ToolkitReviewBinding;
  ctx: ToolkitReviewRuntimeContext;
  toolCall: ToolCall;
}): Promise<PreparedToolkitReview | ToolMessage | null> {
  const { binding, ctx, toolCall } = params;
  const action = {
    toolkitName: binding.toolkit.name, toolName: binding.toolName,
    input: toolCall.args, operation: binding.operation,
  };
  const { hit, matcher, reuseAutoReview } = await checkToolAuthorization(ctx, binding.reviewPolicy.authorization, action);
  if (hit) return null;

  const reviewSpec = await binding.reviewPolicy.request({
    ...action,
    reviewCapabilities: reviewCapabilitiesForGlobalPolicy(ctx),
    authorizationMatcher: matcher,
  });
  if (!reviewSpec) {
    return null;
  }
  if (isToolkitReviewBlock(reviewSpec)) {
    return blockedTool(toolCall, binding.toolkit.name, 'policy_block', reviewSpec.reason);
  }

  const reviewPayload = buildHumanReviewInterruptPayload(toolCall, reviewSpec);
  return {
    ...action,
    toolCall,
    reviewPolicy: binding.reviewPolicy,
    authorizationMatcher: matcher,
    autoReviewContext: binding.toolkit.reviewGuidance,
    ...(matcher ? { authorization: { matcherType: matcher.type, reuseAutoReview } } : {}),
    review: reviewPayload.review,
    reviewPayload,
  };
}

async function emitGlobalReviewAuthorizationEvent(params: {
  ctx: ToolkitReviewRuntimeContext;
  resolution: Extract<GlobalReviewPolicyResolution, { type: typeof GLOBAL_REVIEW_POLICY_RESOLUTION.AUTHORIZE }>;
  reviews: PreparedToolkitReview[];
}) {
  const policyMode = params.ctx.globalReviewPolicy?.mode;
  const eventName = globalReviewPolicyAuthorizedEventName(policyMode);
  if (!eventName) {
    return;
  }
  const firstReview = params.reviews[0];
  await params.ctx.emitRuntimeEvent?.({
    event: 'on_runtime_event',
    name: eventName,
    data: {
      policyMode,
      reason: params.resolution.reason,
      batchSize: params.reviews.length,
      toolCalls: params.reviews.map((review) => ({
        toolName: review.toolName,
        toolkitName: review.toolkitName,
      })),
      ...(params.reviews.length === 1 && firstReview
        ? {
            toolName: firstReview.toolName,
            toolkitName: firstReview.toolkitName,
          }
        : {}),
    },
  });
}

// A paused batch can include calls that were authorized without appearing
// on the form. Their authorization depends on the original execution context.
function reviewEnvironment(ctx: ToolkitReviewRuntimeContext) {
  const policy = ctx.globalReviewPolicy;
  return {
    generation: ctx.authorizationGeneration ?? null,
    workdir: ctx.reviewContext?.workdir ?? null,
    mode: policy?.mode ?? GLOBAL_REVIEW_POLICY_MODE.REQUIRE_AUTHORIZATION,
    reuseAutoAuthorizations: policy?.mode === GLOBAL_REVIEW_POLICY_MODE.CUSTOM && policy.reuseAutoAuthorizations === true,
  };
}

async function prepareReviewBatch(
  calls: ReviewCall[],
  ctx: ToolkitReviewRuntimeContext,
  rejected: ReadonlySet<string>,
  signal?: AbortSignal,
) {
  const batch = {
    environment: reviewEnvironment(ctx),
    pending: [] as ReviewInterruptReview[],
    feedback: [] as ToolMessage[],
    grants: [] as ToolAuthorizationRecord[],
  };
  const reviews: PreparedToolkitReview[] = [];
  for (const { toolCall, binding } of calls) {
    signal?.throwIfAborted();
    // A later one-time or broader grant cannot override this refusal.
    if (rejected.size && rejected.has(actionKey(binding.toolkit.name, toolCall))) {
      batch.feedback.push(blockedTool(toolCall, binding.toolkit.name, 'previously_declined',
        'The user already declined this action in this run.'));
      continue;
    }
    const review = await prepareToolkitToolReview({ binding, ctx, toolCall });
    if (ToolMessage.isInstance(review)) batch.feedback.push(review);
    else if (review) reviews.push(review);
  }
  if (!reviews.length) return batch;
  signal?.throwIfAborted();
  const unresolved = await selectUnresolvedReviews({ ctx, reviews });
  signal?.throwIfAborted();
  const resolution = unresolved.length === 0
    ? {
        type: GLOBAL_REVIEW_POLICY_RESOLUTION.AUTHORIZE,
        reason: 'Every action passed its deterministic toolkit auto-authorization policy.',
      } as const
    : await resolveGlobalReviewBatchPolicy({
        policy: ctx.globalReviewPolicy,
        models: ctx.models,
        messages: ctx.messages,
        task: ctx.reviewContext?.task,
        workdir: ctx.reviewContext?.workdir,
        reviews: unresolved,
      });
  signal?.throwIfAborted();
  if (resolution.type === GLOBAL_REVIEW_POLICY_RESOLUTION.AUTHORIZE) {
    batch.grants = automaticGrants(ctx, unresolved);
    await emitGlobalReviewAuthorizationEvent({ ctx, resolution, reviews });
  } else if (ctx.reviewCapabilities?.humanReview === false) {
    const reason = resolution.reason
      ? `${resolution.reason} Human review is unavailable in this runtime.`
      : 'Human review is required for this tool call, but this runtime cannot collect a human decision.';
    for (const { toolCall, toolkitName } of unresolved) {
      batch.feedback.push(blockedTool(toolCall, toolkitName, 'review_unavailable', reason));
    }
  } else {
    // The policy and operation can contain functions. Persist only the form
    // presented to the user and the exact actions and matchers it governs.
    batch.pending = unresolved.map(({ toolCall, toolkitName, reviewPayload, authorizationMatcher }) =>
      ({ toolCall, toolkitName, reviewPayload, authorizationMatcher }));
  }
  return batch;
}

async function selectUnresolvedReviews(params: {
  ctx: ToolkitReviewRuntimeContext;
  reviews: PreparedToolkitReview[];
}) {
  if (
    params.ctx.globalReviewPolicy?.mode !== GLOBAL_REVIEW_POLICY_MODE.AUTO_AUTHORIZATION
    || params.reviews.length === 0
  ) {
    return params.reviews;
  }

  const unresolved: PreparedToolkitReview[] = [];
  for (const review of params.reviews) {
    const canAutoApprove = review.reviewPolicy.canAutoApprove;
    if (!canAutoApprove) {
      unresolved.push(review);
      continue;
    }
    try {
      const authorized = await canAutoApprove({
        toolkitName: review.toolkitName,
        toolName: review.toolName,
        input: review.input,
        operation: review.operation,
        workdir: params.ctx.reviewContext?.workdir ?? null,
      });
      if (authorized !== true) unresolved.push(review);
    } catch {
      unresolved.push(review);
    }
  }
  return unresolved;
}

async function reviewToolCalls(
  calls: ReviewCall[],
  ctx: ToolkitReviewRuntimeContext,
  previousRefusals: string[],
  signal?: AbortSignal,
) {
  const localRefusals = new Set(previousRefusals);
  const rejected = new Set([...(ctx.rejectedActionKeys ?? []), ...previousRefusals]);
  // Replay the exact original form, including automatic decisions not shown on it.
  const batch = await task('toolkitReviewPolicy', () => prepareReviewBatch(calls, ctx, rejected, signal))();
  signal?.throwIfAborted();
  const decision = batch.pending.length ? await new ReviewInterrupt({ reviews: batch.pending }).run() : undefined;
  const feedback = [...batch.feedback];
  for (const { toolCall, toolkitName, source, reason } of decision?.feedback ?? []) {
    feedback.push(blockedTool(toolCall, toolkitName, source, reason));
    localRefusals.add(actionKey(toolkitName, toolCall));
  }

  const environment = reviewEnvironment(ctx);
  if (isDeepStrictEqual(batch.environment, environment)) {
    return { feedback, localRefusals, grants: decision?.authorizations ?? batch.grants };
  }

  // After a policy change, only identical, explicit one-time approvals survive.
  // Even identical arguments can name a different target in another directory.
  const approvedOnce = new Map(decision?.approvedOnce.map(item => [item.toolCall.id, item]));
  const answered = new Set(feedback.map(message => message.tool_call_id));
  for (const { toolCall, binding } of calls) {
    if (answered.has(toolCall.id!)) continue;
    const approved = approvedOnce.get(toolCall.id);
    if (approved && approved.toolkitName === binding.toolkit.name && environment.workdir === batch.environment.workdir) {
      signal?.throwIfAborted();
      const current = await prepareToolkitToolReview({
        binding, toolCall, ctx: { ...ctx, authorization: undefined },
      });
      signal?.throwIfAborted();
      if (current && !ToolMessage.isInstance(current)
        && isDeepStrictEqual(current.reviewPayload, approved.reviewPayload)) continue;
    }
    feedback.push(blockedTool(toolCall, binding.toolkit.name,
      'policy_block', 'Tool authorization changed while awaiting review.'));
  }
  return { feedback, localRefusals, grants: [] };
}

export function createToolkitReviewMiddleware(
  bindings: ToolkitReviewBinding[],
  ctx: ToolkitReviewRuntimeContext,
): AnyAgentMiddleware | null {
  if (bindings.length === 0) return null;
  const byName = new Map(bindings.map((binding) => [binding.toolName, binding]));

  return createMiddleware({
    name: 'ToolkitReviewMiddleware',
    stateSchema: ToolkitReviewStateSchema,
    contextSchema: subagentRuntimeContextSchema.pick({ executionScope: true }),
    afterModel: {
      canJumpTo: ['model'],
      hook: async (state, runtime) => {
        const message = state.messages.at(-1);
        if (!AIMessage.isInstance(message) || !message.tool_calls?.length) return;
        const calls = message.tool_calls.flatMap(toolCall => {
          const binding = byName.get(toolCall.name);
          return binding ? [{ toolCall, binding }] : [];
        });
        if (!calls.length) return;
        const { runId = '', delegationId } = runtime.context?.executionScope ?? {};
        const generation = ctx.authorizationGeneration;
        // The parent recorder is rebuilt on every resume. Restore only this
        // delegation's committed grants under the same registry generation.
        const saved = state.toolkitReviewGrants;
        const currentGrants = saved && saved.runId === runId && saved.delegationId === delegationId
          && saved.generation === generation && ctx.reviewCapabilities?.sessionAuthorization
          ? saved : null;
        const previous = currentGrants?.records ?? [];
        if (previous.length) ctx.authorization?.record(previous);

        const { feedback, grants, localRefusals } = await reviewToolCalls(
          calls, ctx, readRejectedActionKeys(state, runId), runtime.signal,
        );
        await recordToolAuthorizations(ctx, grants);
        const grantUpdate = grants.length && generation && delegationId
          ? { toolkitReviewGrants: { runId, delegationId, generation, records: mergeToolAuthorizations(previous, grants) } }
          : saved && !currentGrants ? { toolkitReviewGrants: null } : undefined;
        if (!feedback.length) return grantUpdate;
        // Supplying only non-executed receipts leaves approved and unreviewed
        // calls pending for the native ToolNode. A fully answered batch needs
        // no ToolNode and goes straight back to the same budgeted Worker.
        return {
          messages: feedback,
          ...grantUpdate,
          ...(localRefusals.size && { toolkitReviewRefusals: { runId, keys: [...localRefusals] } }),
          ...(feedback.length === message.tool_calls.length && { jumpTo: 'model' as const }),
        };
      },
    },
  });
}
