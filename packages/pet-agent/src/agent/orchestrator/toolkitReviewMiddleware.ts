import { isDeepStrictEqual } from 'node:util';
import { AIMessage, ToolMessage, type BaseMessage, type ToolCall } from '@langchain/core/messages';
import { task } from '@langchain/langgraph';
import { createMiddleware, type AnyAgentMiddleware } from 'langchain';
import { z } from 'zod';
import type {
  AgentToolkit,
  ModelInputModality,
  ToolkitReviewCapabilities,
  ToolReviewPolicy,
  ToolOperationMetadata,
} from '../../types/toolkit';
import type { AgentModels } from '../../types/agent';
import type { SubagentRuntimeEvent } from '../../types/subagent';
import { subagentRuntimeContextSchema } from '../../subagent/runtimeContext';
import { canReuseAutoReviewAuthorization } from '../../autoReview/authorizationReuse';
import {
  buildToolAuthorizationRecord,
  exactAuthorization,
  findToolAuthorization,
  mergeToolAuthorizations,
  readToolAuthorizationMatcher,
  readToolAuthorizationRecord,
  ReviewEffectApplicationError,
  toolAuthorizationMatcherKey,
  toolAuthorizationRecordKey,
  type ToolAuthorizationRecord,
} from '../../autoReview/reviewAuthorizations';
import type { ToolAuthorizationMatcher } from '../../autoReview/authorizationMatchers';
import {
  reviewViewToText,
} from '../../types/reviewSpec';
import type {
  PendingReviewAction,
  ReviewSpec,
  HumanReviewInterruptPayload,
} from '../../types/reviewSpec';
import {
  GLOBAL_REVIEW_POLICY_MODE,
  GLOBAL_REVIEW_POLICY_RESOLUTION,
  GLOBAL_REVIEW_POLICY_RUNTIME_EVENT,
  resolveGlobalReviewBatchPolicy,
  type GlobalReviewPolicy,
  type GlobalReviewPolicyBatchItem,
  type GlobalReviewPolicyResolution,
} from './review/globalReviewPolicy';
import { ReviewInterrupt, type ReviewInterruptReview } from './interrupt';

export type ToolkitReviewRuntimeContext = {
  models: AgentModels;
  /** Input modalities the active model profile accepts. */
  modelInputModalities?: readonly ModelInputModality[];
  messages: BaseMessage[];
  reviewContext?: {
    task?: string | null;
    workdir?: string | null;
  };
  reviewCapabilities?: ToolkitReviewCapabilities;
  globalReviewPolicy?: GlobalReviewPolicy;
  toolAuthorizations?: ToolAuthorizationRecord[];
  authorizationGeneration?: string;
  /** Exact actions already refused during this run, including other delegations. */
  rejectedActionKeys?: readonly string[];
  recordToolAuthorizations?: (
    authorizations: ToolAuthorizationRecord[],
  ) => void | Promise<void>;
  emitRuntimeEvent?: (event: SubagentRuntimeEvent) => void | Promise<void>;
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
  const mode = ctx.globalReviewPolicy?.mode ?? GLOBAL_REVIEW_POLICY_MODE.REQUIRE_AUTHORIZATION;
  if (
    mode !== GLOBAL_REVIEW_POLICY_MODE.AUTO_AUTHORIZATION
    && mode !== GLOBAL_REVIEW_POLICY_MODE.CUSTOM
  ) {
    return ctx.reviewCapabilities;
  }
  const current = ctx.reviewCapabilities ?? {
    humanReview: false,
    sessionAuthorization: false,
  };
  return {
    ...current,
    humanReview: true,
  };
}

function runtimeCanCollectHumanReview(ctx: ToolkitReviewRuntimeContext) {
  return ctx.reviewCapabilities?.humanReview !== false;
}

function toolAuthorizationsForGlobalPolicy(ctx: ToolkitReviewRuntimeContext) {
  if (
    ctx.globalReviewPolicy?.mode === GLOBAL_REVIEW_POLICY_MODE.AUTO_AUTHORIZATION
    || (
      ctx.globalReviewPolicy?.mode === GLOBAL_REVIEW_POLICY_MODE.CUSTOM
      && ctx.globalReviewPolicy.reuseAutoAuthorizations === true
    )
  ) {
    return ctx.toolAuthorizations;
  }
  return ctx.toolAuthorizations?.filter((authorization) =>
    authorization.source !== 'auto_review');
}

function buildHumanReviewUnavailableReason(resolution: GlobalReviewPolicyResolution | null) {
  if (
    resolution?.type === GLOBAL_REVIEW_POLICY_RESOLUTION.REQUIRE_AUTHORIZATION
    && resolution.reason
  ) {
    return `${resolution.reason} Human review is unavailable in this runtime.`;
  }
  return 'Human review is required for this tool call, but this runtime cannot collect a human decision.';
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

function formatReviewPrompt(review: ReviewSpec) {
  return [
    review.view.title,
    reviewViewToText(review.view),
  ].filter((item): item is string => Boolean(item && item.trim())).join('\n');
}

function buildPendingReviewAction(params: {
  toolName: string;
  input: unknown;
  review: ReviewSpec;
  toolCall: ToolCall;
}): PendingReviewAction {
  const prompt = formatReviewPrompt(params.review);
  return {
    actionId: params.toolCall.id!,
    toolName: params.toolName,
    args: inputToActionArgs(params.input),
    ...(prompt ? { description: prompt.split('\n')[0] } : {}),
  };
}

function buildToolReviewId(action: PendingReviewAction) {
  return `tool-review:${action.toolName}:${action.actionId}`;
}

function materializeToolReviewSpec(review: ReviewSpec, action: PendingReviewAction): ReviewSpec {
  const id = buildToolReviewId(action);
  return review.id === id
    ? review
    : { ...review, id };
}

function buildHumanReviewInterruptPayload(params: {
  toolName: string;
  input: unknown;
  review: ReviewSpec;
  toolCall: ToolCall;
}): HumanReviewInterruptPayload {
  const pendingAction = buildPendingReviewAction(params);
  return {
    kind: 'review',
    review: materializeToolReviewSpec(params.review, pendingAction),
    pendingAction,
  };
}

async function recordToolAuthorizations(
  ctx: ToolkitReviewRuntimeContext,
  authorizations: ToolAuthorizationRecord[],
) {
  if (authorizations.length === 0) {
    return;
  }
  if (!ctx.recordToolAuthorizations) {
    throw new ReviewEffectApplicationError(
      'missing_thread',
      'Cannot apply authorization effects without an orchestrator authorization recorder.',
    );
  }
  const existingByKey = new Map(
    mergeToolAuthorizations([], ctx.toolAuthorizations ?? []).map((authorization) => [
      toolAuthorizationRecordKey(authorization),
      authorization,
    ]),
  );
  const changes = mergeToolAuthorizations([], authorizations).filter((authorization) => {
    const existing = existingByKey.get(toolAuthorizationRecordKey(authorization));
    return !existing
      || (existing.source === 'auto_review' && authorization.source === 'human');
  });
  const upgrades = changes.filter((authorization) =>
    existingByKey.get(toolAuthorizationRecordKey(authorization))?.source === 'auto_review');
  await ctx.recordToolAuthorizations(authorizations);
  for (const authorization of changes) {
    await ctx.emitRuntimeEvent?.({
      event: 'on_runtime_event',
      name: 'tool_authorization_recorded',
      data: {
        toolName: authorization.toolName,
        matcherType: authorization.matcher.type,
        source: authorization.source,
        scope: 'thread',
      },
    });
  }
  for (const authorization of upgrades) {
    await ctx.emitRuntimeEvent?.({
      event: 'on_runtime_event',
      name: 'tool_authorization_upgraded',
      data: {
        toolName: authorization.toolName,
        matcherType: authorization.matcher.type,
        source: authorization.source,
        scope: 'thread',
      },
    });
  }
}

/**
 * Auto review owns only the concrete batch it inspected. Reuse that approval
 * only for an explicitly enabled exact subject in the same checkpointed session;
 * broader matcher types cannot inherit an automatic approval.
 */
async function buildAutoReviewSessionAuthorizations(params: {
  ctx: ToolkitReviewRuntimeContext;
  reviews: PreparedToolkitReview[];
}) {
  if (
    params.ctx.globalReviewPolicy?.mode !== GLOBAL_REVIEW_POLICY_MODE.AUTO_AUTHORIZATION
    || params.ctx.reviewCapabilities?.sessionAuthorization !== true
    || !params.ctx.recordToolAuthorizations
  ) {
    return [];
  }

  return params.reviews.flatMap((review) =>
    canReuseAutoReviewAuthorization(review.reviewPolicy.authorization, review.authorizationMatcher)
      && review.authorizationMatcher
      ? [buildToolAuthorizationRecord({
          toolName: review.toolName,
          matcher: review.authorizationMatcher,
          source: 'auto_review',
        })]
      : []);
}

export type ToolkitReviewBinding = {
  toolkit: AgentToolkit;
  toolName: string;
  reviewPolicy: ToolReviewPolicy;
  operation?: ToolOperationMetadata;
};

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

async function buildCandidateAuthorizationMatcher(params: {
  binding: ToolkitReviewBinding;
  input: unknown;
}): Promise<ToolAuthorizationMatcher | null> {
  const buildMatcher = params.binding.reviewPolicy.authorization?.buildMatcher;
  if (!buildMatcher) {
    return null;
  }
  try {
    return readToolAuthorizationMatcher(await buildMatcher({
      toolkitName: params.binding.toolkit.name,
      toolName: params.binding.toolName,
      input: params.input,
      operation: params.binding.operation,
    }));
  } catch {
    // Matcher construction is optional reuse metadata. A policy bug must fail
    // closed into the normal review path, never authorize the current call.
    return null;
  }
}

async function prepareToolkitToolReview(params: {
  binding: ToolkitReviewBinding;
  ctx: ToolkitReviewRuntimeContext;
  toolCall: ToolCall;
}): Promise<PreparedToolkitReview | ToolMessage | null> {
  const { binding, ctx, toolCall } = params;
  const currentInput = toolCall.args;
  const reviewCapabilities = reviewCapabilitiesForGlobalPolicy(ctx);
  const authorizationMatcher = await buildCandidateAuthorizationMatcher({
    binding,
    input: currentInput,
  });
  const activeAuthorization = authorizationMatcher
    && reviewCapabilities?.sessionAuthorization === true
    ? findToolAuthorization({
      authorizations: (toolAuthorizationsForGlobalPolicy(ctx) ?? []).filter(record =>
        record.source !== 'auto_review'
        || canReuseAutoReviewAuthorization(binding.reviewPolicy.authorization, authorizationMatcher)),
      toolName: binding.toolName,
      candidateMatcher: authorizationMatcher,
    })
    : undefined;
  if (activeAuthorization) {
    await ctx.emitRuntimeEvent?.({
      event: 'on_runtime_event',
      name: 'tool_authorization_hit',
      data: {
        toolName: binding.toolName,
        matcherType: authorizationMatcher?.type,
        source: activeAuthorization.source,
        scope: 'thread',
      },
    });
    return null;
  }
  if (binding.reviewPolicy.authorization?.buildMatcher) {
    await ctx.emitRuntimeEvent?.({
      event: 'on_runtime_event',
      name: 'tool_authorization_miss',
      data: {
        toolName: binding.toolName,
        matcherType: authorizationMatcher?.type,
        scope: 'thread',
      },
    });
  }
  const reviewSpec = await binding.reviewPolicy.request({
    toolkitName: binding.toolkit.name,
    toolName: binding.toolName,
    input: currentInput,
    operation: binding.operation,
    reviewCapabilities,
    authorizationMatcher,
  });

  if (!reviewSpec) {
    return null;
  }
  if (isToolkitReviewBlock(reviewSpec)) {
    return blockedTool(toolCall, binding.toolkit.name, 'policy_block', reviewSpec.reason);
  }

  const reviewPayload = buildHumanReviewInterruptPayload({
    toolName: binding.toolName,
    input: currentInput,
    review: reviewSpec,
    toolCall,
  });
  return {
    toolCall,
    toolkitName: binding.toolkit.name,
    toolName: binding.toolName,
    input: currentInput,
    operation: binding.operation,
    reviewPolicy: binding.reviewPolicy,
    authorizationMatcher,
    autoReviewContext: binding.toolkit.reviewGuidance,
    ...(authorizationMatcher ? { authorization: {
      matcherType: authorizationMatcher.type,
      reuseAutoReview: canReuseAutoReviewAuthorization(binding.reviewPolicy.authorization, authorizationMatcher),
    } } : {}),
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
  calls: { toolCall: ToolCall; binding: ToolkitReviewBinding }[],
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
    batch.grants = await buildAutoReviewSessionAuthorizations({ ctx, reviews: unresolved });
    await emitGlobalReviewAuthorizationEvent({ ctx, resolution, reviews });
  } else if (!runtimeCanCollectHumanReview(ctx)) {
    const reason = buildHumanReviewUnavailableReason(resolution);
    for (const { toolCall, toolkitName } of unresolved) {
      batch.feedback.push(blockedTool(toolCall, toolkitName, 'review_unavailable', reason));
    }
  } else {
    // The policy and operation can contain functions. Persist only the form
    // presented to the user and the exact actions and matchers it governs.
    batch.pending = unresolved.map(({ toolCall, toolkitName, toolName, input, reviewPayload, authorizationMatcher }) =>
      ({ toolCall, toolkitName, toolName, input, reviewPayload, authorizationMatcher }));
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
        if (previous.length) await ctx.recordToolAuthorizations?.(previous);

        const localRefusals = new Set(readRejectedActionKeys(state, runId));
        const rejected = new Set([...(ctx.rejectedActionKeys ?? []), ...localRefusals]);
        // On resume the request policy or quick check may give a different
        // answer. Only the original, checkpointed form can accept a decision.
        const batch = await task('toolkitReviewPolicy', () =>
          prepareReviewBatch(calls, ctx, rejected, runtime.signal))();
        runtime.signal?.throwIfAborted();
        const feedback = [...batch.feedback];
        let grants = batch.grants;
        let approvedOnce: ReviewInterruptReview[] = [];
        if (batch.pending.length) {
          const result = await new ReviewInterrupt({ reviews: batch.pending }).run();
          grants = result.authorizations;
          approvedOnce = result.approvedOnce;
          for (const { toolCall, toolkitName, source, reason } of result.feedback) {
            feedback.push(blockedTool(toolCall, toolkitName, source, reason));
            localRefusals.add(actionKey(toolkitName, toolCall));
          }
        }
        const environment = reviewEnvironment(ctx);
        if (!isDeepStrictEqual(batch.environment, environment)) {
          // Only an explicit, one-time approval can survive a policy change.
          // Even identical arguments can target a different object in another directory.
          grants = [];
          const answered = new Set(feedback.map(message => message.tool_call_id));
          for (const { toolCall, binding } of calls) {
            if (answered.has(toolCall.id!)) continue;
            const approved = approvedOnce.find(item => item.toolCall.id === toolCall.id);
            if (approved && approved.toolkitName === binding.toolkit.name
              && environment.workdir === batch.environment.workdir) {
              runtime.signal?.throwIfAborted();
              const current = await prepareToolkitToolReview({
                binding, toolCall, ctx: { ...ctx, toolAuthorizations: [] },
              });
              runtime.signal?.throwIfAborted();
              if (current && !ToolMessage.isInstance(current)
                && isDeepStrictEqual(current.reviewPayload, approved.reviewPayload)) continue;
            }
            feedback.push(blockedTool(toolCall, binding.toolkit.name,
              'policy_block', 'Tool authorization changed while awaiting review.'));
          }
        }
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
