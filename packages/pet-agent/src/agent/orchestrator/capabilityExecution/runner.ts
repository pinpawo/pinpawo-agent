import { randomUUID } from 'node:crypto';
import { hasOnlyKeys, isJsonObject, parseDeliverables, type Deliverable } from '@pinpawo/agent-contracts';
import { createSubagent } from '../../../subagent/createSubagent';
import { getAgentRuntimeContext } from '../../../runtime/context';
import type { SubagentRunInput } from '../../../types/subagent';
import { collectWorkerEvidence } from '../../messages/evidence';
import { selectCapabilityMessages } from '../messageViews';
import { collectToolkitOperations, resolveToolkitExecution } from '../subagentDispatch';
import { emitRuntimeEventToStreamWriter } from '../../../utils/streamWriterEvents';
import { createToolAuthorizationRecorder } from '../runtime/authorization';
import { CAPABILITY_SUBAGENT_MAX_ITERATIONS } from '../runtime/constants';
import { readRejectedActionKeys } from '../toolkitReviewMiddleware';
import { readThreadId } from '../runtime/config';
import type {
  CapabilityExecutionContext,
  CapabilityExecutionInput,
  CapabilityExecutionOptions,
  CapabilityExecutionResult,
} from './types';

/**
 * One Capability attempt: briefing -> isolated execution -> evidence handoff.
 * The caller owns scheduling, state application, acceptance and run control.
 * No mutable execution state is retained between calls.
 */
export function createCapabilityExecutor(options: CapabilityExecutionOptions) {
  const runSubagent = options.runSubagent ?? createSubagent;
  const {
    subagentContextWindowTokens,
    subagentGenerationReserveTokens,
  } = options;

  return async function executeCapability(
    input: CapabilityExecutionInput,
    context: CapabilityExecutionContext,
  ): Promise<CapabilityExecutionResult> {
    const { runnableConfig, review, evidenceOwner } = context;
    const { workdir } = getAgentRuntimeContext(runnableConfig);
    const threadId = readThreadId(runnableConfig);
    const { delegation } = input;
    const { capability } = input.capability;
    const scope = {
      lane: `capability:${capability.name}` as const,
      delegationId: delegation.id,
      runId: delegation.runId,
    };
    if (!scope.delegationId || !scope.runId) {
      throw new Error('Capability execution requires a complete delegation identity.');
    }
    const toolkitList = [...input.capability.toolkits];
    const { runId } = scope;
    const { canonicalMessages, messages: modelHistory, briefing } = selectCapabilityMessages(input, runnableConfig);
    const messages = [...canonicalMessages, briefing];
    const authorizationRecorder = createToolAuthorizationRecorder(
      [...review.authorizations],
    );
    const toolkitContext = {
      models: options.models,
      modelInputModalities: options.modelInputModalities,
      messages,
      reviewContext: {
        task: delegation.task,
        workdir: workdir ?? null,
      },
      reviewCapabilities: review.hostCapabilities,
      globalReviewPolicy: review.policy,
      toolAuthorizations: authorizationRecorder.active,
      authorizationGeneration: review.authorizationGeneration,
      rejectedActionKeys: review.rejectedActionKeys,
      recordToolAuthorizations: authorizationRecorder.recordToolAuthorizations,
      // Runtime events (authorization notices) surface as `custom` protocol
      // events on the root stream (#322); review emits from afterModel
      // middleware, where the writer is reachable at call time.
      emitRuntimeEvent: emitRuntimeEventToStreamWriter,
    };
    const usedResolvedToolkitExecution = await resolveToolkitExecution(
      toolkitList,
      undefined,
      toolkitContext,
    );
    const signal = runnableConfig?.signal;
    function readDeliverables(state: Readonly<Record<string, unknown>>) {
      const deliverables = new Map<string, Deliverable>();
      for (const toolkit of usedResolvedToolkitExecution.toolkits) {
        if (!toolkit.getResult) continue;
        signal?.throwIfAborted();
        const toolkitResult = toolkit.getResult(state);
        signal?.throwIfAborted();
        let references: Deliverable[];
        try {
          if (!isJsonObject(toolkitResult) || !hasOnlyKeys(toolkitResult, ['deliverables'])) {
            throw new Error('Expected an object containing only deliverables.');
          }
          references = parseDeliverables(toolkitResult.deliverables);
        } catch (cause) {
          throw new Error(`Toolkit "${toolkit.name}" returned an invalid result.`, { cause });
        }
        for (const reference of references) {
          if (!deliverables.has(reference.uri)) deliverables.set(reference.uri, reference);
        }
      }
      return deliverables;
    }
    const subagentInput: SubagentRunInput = {
      model: options.models.subagent ?? options.models.act,
      tools: usedResolvedToolkitExecution.tools,
      stateSchema: usedResolvedToolkitExecution.stateSchema,
      promptSections: [
        ...usedResolvedToolkitExecution.toolkits
          .filter((toolkit) => Boolean(toolkit.instructions?.trim()))
          .map((toolkit) => ({
            id: `toolkit:${toolkit.name}`,
            owner: toolkit.name,
            content: toolkit.instructions as string,
          })),
        {
          id: `capability:${capability.name}`,
          owner: capability.name,
          content: capability.instructions.content,
        },
      ],
      operations: collectToolkitOperations(usedResolvedToolkitExecution.toolkits),
      messages,
      continuation: {
        scope,
        evidenceOwner,
        modelHistory,
        briefing,
        readDeliverableUris: state => [...readDeliverables(state).keys()],
      },
      maxIterations: CAPABILITY_SUBAGENT_MAX_ITERATIONS,
      contextWindowTokens: subagentContextWindowTokens,
      generationReserveTokens: subagentGenerationReserveTokens,
      middleware: usedResolvedToolkitExecution.middleware,
      runtimeContext: {
        modelInputModalities: options.modelInputModalities ?? ['text'],
        executionScope: {
          threadId,
          runId,
          delegationId: scope.delegationId,
          workdir: workdir ?? null,
        },
      },
      runnableConfig,
      signal: runnableConfig?.signal,
    };
    let result = await runSubagent(subagentInput);
    signal?.throwIfAborted();
    const priorDeliverableUris = new Set(result.continuation?.priorDeliverableUris);
    const deliverables = [...readDeliverables(result.state).values()]
      .filter(({ uri }) => !priorDeliverableUris.has(uri));
    signal?.throwIfAborted();

    if (capability.lifecycle?.finalize) {
      const finalized = await capability.lifecycle.finalize(result, {
        models: options.models,
        messages,
        threadId,
        capabilityId: capability.name,
        delegationId: scope.delegationId,
        runId,
      });
      result = {
        ...result,
        ...(finalized?.output !== undefined
          ? { output: finalized.output }
          : {}),
      };
    }
    signal?.throwIfAborted();

    const { output } = result;
    const delivery = output?.trim() ? {
      id: `delivery:${scope.runId}:${scope.delegationId}:${randomUUID()}`,
      scope,
      task: delegation.task,
      text: output,
    } : null;
    return {
      status: delivery ? 'returned' : 'missing_deliverable',
      rejectedActionKeys: readRejectedActionKeys(result.state, runId),
      delivery,
      ...(delivery && evidenceOwner && {
        evidence: collectWorkerEvidence(result.messages, scope, evidenceOwner),
      }),
      deliverables,
      tokenUsage: result.tokenUsage ?? null,
      ...(result.initialInputTokens !== undefined ? { initialInputTokens: result.initialInputTokens } : {}),
      toolAuthorizations: [...authorizationRecorder.active],
    };
  };
}
