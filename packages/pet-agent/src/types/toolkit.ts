import {
  isStructuredTool,
  type StructuredTool,
} from '@langchain/core/tools';
import { StateSchema, type AnyStateSchema } from '@langchain/langgraph';
import type { Deliverable, SourceReference } from '@pinpawo/agent-contracts';
import { wrapToolCancellation } from './toolCancellation';

import type { ToolReviewPolicy, ToolOperationMetadata, ToolkitReviewGuidance } from '../autoReview/policy';
import { TOOLKIT_REVIEW_GUIDANCE_FIELD_MAX_CHARS } from '../autoReview/policy';
export { TOOLKIT_REVIEW_GUIDANCE_FIELD_MAX_CHARS } from '../autoReview/policy';
export type {
  ToolkitReviewCapabilities,
  ToolOperationMetadata,
  ToolReviewContext,
  ToolAuthorizationContext,
  ToolAutoAuthorizationContext,
  ToolAuthorizationPolicy,
  ToolReviewBlock,
  ToolReviewResult,
  ToolReviewPolicy,
  ToolkitReviewGuidance,
} from '../autoReview/policy';

export type NamedStructuredTool<TName extends string = string> = StructuredTool & {
  /**
   * Tool names are stable by convention for one registry generation. Hosts
   * must not rename an executable Tool after it has been registered.
   *
   * This remains mutable because StructuredTool declares a writable `name`;
   * an intersection cannot strengthen that inherited property to readonly.
   */
  name: TName;
};

/** `file` currently means native PDF input, not arbitrary binary formats. */
export type ModelInputModality = 'text' | 'image' | 'file';

export type ToolDefinition<
  TTool extends NamedStructuredTool = NamedStructuredTool,
> = {
  readonly tool: TTool;
  readonly operation?: ToolOperationMetadata;
  readonly review?: ToolReviewPolicy;
  /**
   * Model input capabilities this tool needs before it may be bound. Tools that
   * feed content back to the model in a non-text modality declare it here, so
   * binding is decided from the active model profile instead of being inferred
   * from a model name at call time.
   */
  readonly requiresInputModalities?: readonly ModelInputModality[];
};

export type ToolkitAvailability =
  | { available: true }
  | { available: false; reason: string };

export type ToolkitAvailabilityCheck = () =>
  | ToolkitAvailability
  | Promise<ToolkitAvailability>;

/**
 * How a Toolkit binds its calls to a logical session of an RS.
 *
 * `agent-session`: one RS logical session per Agent session (threadId). Finer
 * execution layers — task, run, delegation — share that session.
 */
export type ToolkitRSSessionBinding = 'agent-session';

/**
 * One execution-environment dependency (RS) a Toolkit declares.
 *
 * The declaration exists for Host assembly only: the Host selects an RS
 * instance satisfying the contract and injects it through the Toolkit's own
 * typed factory. The framework validates its shape and nothing else; registry
 * compilation and execution never read it.
 */
export type ToolkitRSRequirement = Readonly<{
  /** Stable contract identifier, e.g. `pinpawo.shell-rs`. */
  contract: string;
  /** Contract major version; a positive integer. */
  version: number;
  session: ToolkitRSSessionBinding;
}>;

/**
 * Minimal lifecycle every RS exposes to its Host.
 *
 * An RS holds a real execution environment and the interaction state Agent
 * sessions leave in it. Its typed operations are its own; only these two are
 * shared. There is deliberately no `closeSession`: tool calls, runs and Host
 * disconnects never end an RS logical session.
 */
export type ToolkitRS = {
  /** Contract this instance implements; matched against Toolkit requirements. */
  readonly contract: string;
  readonly version: number;
  /**
   * Availability of this instance. It is the availability source of every
   * Toolkit that depends on it, and of nothing else.
   */
  status(): ToolkitAvailability | Promise<ToolkitAvailability>;
  /**
   * Idempotently establish the logical session for one Agent session. The id
   * is opaque to the RS. An RS may also establish it lazily on first use.
   */
  ensureSession(agentSessionId: string): void | Promise<void>;
};

export async function evaluateToolkitAvailability(
  toolkit: AgentToolkit,
): Promise<ToolkitAvailability> {
  if (!toolkit.availability) {
    return { available: true };
  }
  try {
    const availability = await toolkit.availability();
    if (availability?.available === true) {
      return { available: true };
    }
    if (
      availability?.available === false
      && typeof availability.reason === 'string'
      && availability.reason.trim()
    ) {
      return {
        available: false,
        reason: availability.reason,
      };
    }
    return {
      available: false,
      reason: `Toolkit "${toolkit.name}" availability returned an invalid result`,
    };
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : 'availability check failed',
    };
  }
}

/**
 * Resolve one complete Toolkit inventory for the registry generation being
 * assembled. This function deliberately has no cross-generation cache.
 */
export async function filterAvailableToolkits(
  toolkits: readonly AgentToolkit[],
): Promise<AgentToolkit[]> {
  const records = await Promise.all(
    toolkits.map(async (toolkit) => ({
      toolkit,
      availability: await evaluateToolkitAvailability(toolkit),
    })),
  );
  return records
    .filter(({ availability }) => availability.available)
    .map(({ toolkit }) => toolkit);
}

export type ToolkitResult = {
  deliverables: readonly Deliverable[];
  sourceRefs?: readonly SourceReference[];
};

export type AgentToolkit = {
  readonly name: string;
  readonly description: string;
  /** May be empty when non-blank instructions contribute execution context. */
  readonly tools: readonly ToolDefinition[];
  readonly instructions?: string;
  /** Native state fields owned by this Toolkit for each Capability execution. */
  readonly stateSchema?: AnyStateSchema;
  /** Synchronously project this Toolkit's execution state into public results. */
  readonly getResult?: (state: Readonly<Record<string, unknown>>, scope?: { readonly delegationId: string }) => ToolkitResult;
  readonly availability?: ToolkitAvailabilityCheck;
  readonly reviewGuidance?: ToolkitReviewGuidance;
  /**
   * Execution-environment dependencies, keyed by the Toolkit's own name for
   * them. Host assembly metadata only; see {@link ToolkitRSRequirement}.
   */
  readonly requires?: Readonly<Record<string, ToolkitRSRequirement>>;
};

function assertToolkitReviewGuidance(
  ownerName: string,
  guidance: ToolkitReviewGuidance | undefined,
) {
  if (!guidance) return;
  if (typeof guidance !== 'object' || Array.isArray(guidance)) {
    throw new Error(`Toolkit "${ownerName}" review guidance must be an object`);
  }

  for (const field of ['allow', 'ask'] as const) {
    const value = guidance[field];
    if (typeof value !== 'string') {
      throw new Error(`Toolkit "${ownerName}" review guidance ${field} must be a string`);
    }
    if (value.length > TOOLKIT_REVIEW_GUIDANCE_FIELD_MAX_CHARS) {
      throw new Error(
        `Toolkit "${ownerName}" review guidance ${field} exceeds ${TOOLKIT_REVIEW_GUIDANCE_FIELD_MAX_CHARS.toString()} characters`,
      );
    }
  }
}

function assertOptionalFunction(
  owner: string,
  value: unknown,
) {
  if (value !== undefined && typeof value !== 'function') {
    throw new Error(`${owner} must be a function`);
  }
}

function assertToolkitRequirements(
  ownerName: string,
  requires: AgentToolkit['requires'],
) {
  if (requires === undefined) return;
  if (!requires || typeof requires !== 'object' || Array.isArray(requires)) {
    throw new Error(`Toolkit "${ownerName}" requires must be an object`);
  }
  for (const [key, requirement] of Object.entries(requires)) {
    const owner = `Toolkit "${ownerName}" requires.${key}`;
    if (!key.trim()) {
      throw new Error(`Toolkit "${ownerName}" requires contains an empty key`);
    }
    if (!requirement || typeof requirement !== 'object' || Array.isArray(requirement)) {
      throw new Error(`${owner} must be an object`);
    }
    if (typeof requirement.contract !== 'string' || !requirement.contract.trim()) {
      throw new Error(`${owner}.contract must not be empty`);
    }
    if (!Number.isInteger(requirement.version) || requirement.version < 1) {
      throw new Error(`${owner}.version must be a positive integer`);
    }
    if (requirement.session !== 'agent-session') {
      throw new Error(`${owner}.session must be "agent-session"`);
    }
  }
}

export function validateToolkitDefinition(toolkit: AgentToolkit) {
  if (!toolkit || typeof toolkit !== 'object' || Array.isArray(toolkit)) {
    throw new Error('Toolkit definition must be an object');
  }
  if (typeof toolkit.name !== 'string' || !toolkit.name.trim()) {
    throw new Error('Toolkit name must not be empty');
  }
  if (typeof toolkit.description !== 'string' || !toolkit.description.trim()) {
    throw new Error(`Toolkit "${toolkit.name}" description must not be empty`);
  }
  if (!Array.isArray(toolkit.tools)) {
    throw new Error(`Toolkit "${toolkit.name}" tools must be an array`);
  }
  if (toolkit.instructions !== undefined && typeof toolkit.instructions !== 'string') {
    throw new Error(`Toolkit "${toolkit.name}" instructions must be a string`);
  }
  if (toolkit.stateSchema !== undefined && !StateSchema.isInstance(toolkit.stateSchema)) {
    throw new Error(`Toolkit "${toolkit.name}" stateSchema must be a native StateSchema`);
  }
  assertOptionalFunction(`Toolkit "${toolkit.name}" getResult`, toolkit.getResult);
  if (toolkit.tools.length === 0 && !toolkit.instructions?.trim()) {
    throw new Error(`Toolkit "${toolkit.name}" must define at least one tool or non-empty instructions`);
  }
  if (toolkit.availability !== undefined && typeof toolkit.availability !== 'function') {
    throw new Error(`Toolkit "${toolkit.name}" availability must be a function`);
  }
  assertToolkitRequirements(toolkit.name, toolkit.requires);

  assertToolkitReviewGuidance(toolkit.name, toolkit.reviewGuidance);

  const toolNames = new Set<string>();
  for (const definition of toolkit.tools) {
    const toolName = definition?.tool?.name;
    if (typeof toolName !== 'string' || !toolName.trim()) {
      throw new Error(`Toolkit "${toolkit.name}" contains a tool without a name`);
    }
    if (
      !isStructuredTool(definition.tool)
      || typeof definition.tool.invoke !== 'function'
    ) {
      throw new Error(
        `Toolkit "${toolkit.name}" tool "${toolName}" must be an executable StructuredTool`,
      );
    }
    if (toolNames.has(toolName)) {
      throw new Error(`Toolkit "${toolkit.name}" defines duplicate tool "${toolName}"`);
    }
    if (
      definition.operation !== undefined
      && (typeof definition.operation !== 'object' || Array.isArray(definition.operation))
    ) {
      throw new Error(
        `Toolkit "${toolkit.name}" tool "${toolName}" operation must be an object`,
      );
    }
    if (definition.operation) {
      const owner = `Toolkit "${toolkit.name}" tool "${toolName}" operation`;
      assertOptionalFunction(`${owner}.summarize`, definition.operation.summarize);
    }
    if (
      definition.review !== undefined
      && (
        typeof definition.review !== 'object'
        || Array.isArray(definition.review)
        || typeof definition.review.request !== 'function'
      )
    ) {
      throw new Error(
        `Toolkit "${toolkit.name}" tool "${toolName}" review must define request()`,
      );
    }
    if (definition.review) {
      assertOptionalFunction(`Toolkit "${toolkit.name}" tool "${toolName}" review.canAutoApprove`, definition.review.canAutoApprove);
      const authorization = definition.review.authorization;
      if (authorization !== undefined) {
        const owner = `Toolkit "${toolkit.name}" tool "${toolName}" review.authorization`;
        if (!authorization || typeof authorization !== 'object' || Array.isArray(authorization)) {
          throw new Error(`${owner} must define buildMatcher()`);
        }
        assertOptionalFunction(`${owner}.buildMatcher`, authorization.buildMatcher);
        if (authorization.reuseAutoReview !== undefined
          && (typeof authorization.reuseAutoReview !== 'boolean' || !authorization.buildMatcher)) {
          throw new Error(`${owner}.reuseAutoReview requires a matcher policy and a boolean value`);
        }
        if (!authorization.buildMatcher) {
          throw new Error(`${owner} must define buildMatcher()`);
        }
      }
    }
    if (definition.requiresInputModalities !== undefined) {
      if (
        !Array.isArray(definition.requiresInputModalities)
        || definition.requiresInputModalities.length === 0
        || definition.requiresInputModalities.some(
          (modality: unknown) => modality !== 'text' && modality !== 'image' && modality !== 'file',
        )
      ) {
        throw new Error(
          `Toolkit "${toolkit.name}" tool "${toolName}" requiresInputModalities must contain supported modalities`,
        );
      }
    }
    toolNames.add(toolName);
  }
}

export function defineToolkit<
  const TTools extends readonly ToolDefinition[],
>(
  definition: Omit<AgentToolkit, 'tools'> & { tools: TTools },
): Omit<AgentToolkit, 'tools'> & { tools: TTools } {
  validateToolkitDefinition(definition);
  return {
    ...definition,
    // Cancellation must never reach the graph as a successful result. How a
    // tool cleans up when cancelled is its own business; that it propagates
    // at all is the toolkit contract's.
    tools: definition.tools.map((toolDefinition) => ({
      ...toolDefinition,
      tool: wrapToolCancellation(toolDefinition.tool),
    })) as unknown as TTools,
  };
}
