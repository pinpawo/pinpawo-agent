import { canReuseAutoReviewAuthorization } from '../../../autoReview/authorizationReuse';
import type {
  ToolAuthorizationContext,
  ToolAuthorizationPolicy,
  ToolkitReviewCapabilities,
  ToolReviewPolicy,
} from '../../../autoReview/policy';
import {
  buildToolAuthorizationRecord,
  putToolAuthorization,
  readToolAuthorizationMatcher,
  readToolAuthorizationRecord,
  ReviewEffectApplicationError,
  toolAuthorizationKey,
  type ToolAuthorizationMatcher,
  type ToolAuthorizationRecord,
} from '../../../autoReview/reviewAuthorizations';
import type { SubagentRuntimeEvent } from '../../../types/subagent';
import { GLOBAL_REVIEW_POLICY_MODE, type GlobalReviewPolicy } from '../review/globalReviewPolicy';

/** One delegation's view of the session grants. Only snapshots leave the Worker. */
export function createToolAuthorizationRecorder(current: readonly ToolAuthorizationRecord[]) {
  const active = new Map<string, ToolAuthorizationRecord>();
  for (const entry of current) {
    const record = readToolAuthorizationRecord(entry);
    if (record) putToolAuthorization(active, record);
  }

  return {
    lookup(toolName: string, matcher: ToolAuthorizationMatcher) {
      return active.get(toolAuthorizationKey(toolName, matcher))?.source;
    },
    record(grants: readonly ToolAuthorizationRecord[]) {
      // Normalize the whole batch before committing. Two decisions for the
      // same identity produce one change relative to the pre-batch snapshot.
      const pending = new Map<string, ToolAuthorizationRecord>();
      for (const grant of grants) {
        const record = readToolAuthorizationRecord(grant);
        if (!record) throw new TypeError('Authorization batches must contain only valid records.');
        putToolAuthorization(pending, record);
      }
      const recorded = [];
      const upgraded = [];
      for (const record of pending.values()) {
        const change = putToolAuthorization(active, record);
        if (!change) continue;
        // Diagnostics carry no live records or matcher contents.
        const summary = { toolName: record.toolName, matcherType: record.matcher.type, source: record.source };
        recorded.push(summary);
        if (change === 'upgraded') upgraded.push(summary);
      }
      return { recorded, upgraded };
    },
    snapshot: () => [...active.values()].map(record => ({ ...record, matcher: { ...record.matcher } })),
  };
}

export type ReviewAuthorizationContext = {
  authorization?: ReturnType<typeof createToolAuthorizationRecorder>;
  reviewCapabilities?: ToolkitReviewCapabilities;
  globalReviewPolicy?: GlobalReviewPolicy;
  emitRuntimeEvent?: (event: SubagentRuntimeEvent) => void | Promise<void>;
};

function allowsAutomaticGrants(policy?: GlobalReviewPolicy) {
  return policy?.mode === GLOBAL_REVIEW_POLICY_MODE.AUTO_AUTHORIZATION
    || (policy?.mode === GLOBAL_REVIEW_POLICY_MODE.CUSTOM && policy.reuseAutoAuthorizations === true);
}

/** Build the candidate once. A failed or missing matcher leaves ordinary review in control. */
export async function checkToolAuthorization(
  ctx: ReviewAuthorizationContext,
  policy: ToolAuthorizationPolicy | undefined,
  action: ToolAuthorizationContext,
) {
  const buildMatcher = policy?.buildMatcher;
  let matcher: ToolAuthorizationMatcher | null = null;
  if (buildMatcher) {
    try {
      matcher = readToolAuthorizationMatcher(await buildMatcher({ ...action }));
    } catch {
      // The optional reuse policy cannot approve a call on failure.
    }
  }
  const reuseAutoReview = canReuseAutoReviewAuthorization(policy, matcher);
  const source = matcher && ctx.reviewCapabilities?.sessionAuthorization === true
    ? ctx.authorization?.lookup(action.toolName, matcher) : undefined;
  const hit = source === 'human'
    || (source === 'auto_review' && reuseAutoReview && allowsAutomaticGrants(ctx.globalReviewPolicy));
  if (buildMatcher) {
    await ctx.emitRuntimeEvent?.({
      event: 'on_runtime_event',
      name: hit ? 'tool_authorization_hit' : 'tool_authorization_miss',
      data: {
        toolName: action.toolName, matcherType: matcher?.type, scope: 'thread',
        ...(hit && { source }),
      },
    });
  }
  return { hit, matcher, reuseAutoReview };
}

/** Only the actions actually assessed by the automatic reviewer can earn a grant. */
export function automaticGrants(
  ctx: ReviewAuthorizationContext,
  assessed: readonly {
    toolName: string;
    authorizationMatcher: ToolAuthorizationMatcher | null;
    reviewPolicy: ToolReviewPolicy;
  }[],
) {
  if (!ctx.authorization || ctx.reviewCapabilities?.sessionAuthorization !== true
    || ctx.globalReviewPolicy?.mode !== GLOBAL_REVIEW_POLICY_MODE.AUTO_AUTHORIZATION) return [];

  return assessed.flatMap(({ toolName, authorizationMatcher, reviewPolicy }) =>
    authorizationMatcher && canReuseAutoReviewAuthorization(reviewPolicy.authorization, authorizationMatcher)
      ? [buildToolAuthorizationRecord({ toolName, matcher: authorizationMatcher, source: 'auto_review' })]
      : []);
}

export async function recordToolAuthorizations(ctx: ReviewAuthorizationContext, grants: ToolAuthorizationRecord[]) {
  if (!grants.length) return;
  if (!ctx.authorization) {
    throw new ReviewEffectApplicationError('missing_thread',
      'Cannot apply authorization effects without an orchestrator authorization recorder.');
  }
  const { recorded, upgraded } = ctx.authorization.record(grants);
  for (const [name, changes] of [
    ['tool_authorization_recorded', recorded],
    ['tool_authorization_upgraded', upgraded],
  ] as const) {
    for (const change of changes) {
      await ctx.emitRuntimeEvent?.({ event: 'on_runtime_event', name, data: { ...change, scope: 'thread' } });
    }
  }
}
