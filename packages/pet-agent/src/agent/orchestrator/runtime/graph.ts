import { StateGraph, START, END, isGraphBubbleUp } from '@langchain/langgraph';
import type { InteropZodObject } from '@langchain/core/utils/types';
import { agentRuntimeContextSchema } from '../../../runtime/context';
import {
  OrchestratorState,
} from '../state';
import type {
  OrchestratorConfig,
} from '../types';
import {
  readSubagentContextWindowTokens,
  readSubagentGenerationReserveTokens,
} from './config';
import { createExecuteSelectedWorkTool } from './executeSelectedWorkTool';
import { ToolNode } from '@langchain/langgraph/prebuilt';
import { recoverCapabilityError } from './capabilityError';
import { createRunSupervisorNode } from './nodes/runSupervisor';
import {
  captureRunUserRequest,
  createEntryAnswerSubgraph,
} from './nodes/entryAnswer';
import {
  createCompactContextNode,
  createPrepareNode,
} from './nodes/prepare';
import { createDelegationBoundary } from './nodes/delegationBoundary';
import { createRunTerminationHandlers } from './runTermination';
import { validateCheckpointInterrupts } from '../interrupt/validateCheckpointInterrupts';
import { dispatchParallel, joinParallel, type CapabilityTask } from './parallelDelegations';

// --- Graph builder ---

export function createOrchestratorGraph(config: OrchestratorConfig) {
  if (!config.checkpoint) throw new Error('Orchestrator requires a checkpointer.');
  const subagentContextWindowTokens = readSubagentContextWindowTokens(config);
  const subagentGenerationReserveTokens = readSubagentGenerationReserveTokens(config);
  const prepare = createPrepareNode();
  const compactContext = createCompactContextNode({ config });
  const executeSelectedWork = createExecuteSelectedWorkTool({
    models: config.models, modelInputModalities: config.modelInputModalities,
    subagentContextWindowTokens, subagentGenerationReserveTokens,
  });
  const runSupervisor = createRunSupervisorNode(config);
  const runTermination = createRunTerminationHandlers();
  const executor = new ToolNode<typeof OrchestratorState.State>([executeSelectedWork], { handleToolErrors: false });

  const entryAnswer = createEntryAnswerSubgraph(config);

  // LangGraph maps a Zod context object's optional keys to required properties
  // whose values may be undefined. Keep the runtime schema, without making a
  // newly optional invocation field mandatory for every graph caller.
  const graph = new StateGraph(OrchestratorState, agentRuntimeContextSchema as InteropZodObject)
    .addNode('prepare', prepare, { ends: ['compactContext', 'throwRunFailure'], errorHandler: runTermination.onNodeError })
    .addNode('compactContext', compactContext, { ends: ['throwRunFailure'], errorHandler: runTermination.onNodeError })
    .addNode('captureUserRequest', captureRunUserRequest, { ends: ['throwRunFailure'], errorHandler: runTermination.onNodeError })
    .addNode('entryAnswer', entryAnswer, {
      ends: ['runSupervisor', 'throwRunFailure'],
      errorHandler: runTermination.onNodeError,
    })
    .addNode('runSupervisor', runSupervisor, {
      ends: [END, 'capability', 'parallel', 'throwRunFailure'],
      errorHandler: runTermination.onNodeError,
    })
    .addNode('parallel', dispatchParallel, { ends: ['capability', 'throwRunFailure'], errorHandler: runTermination.onNodeError })
    .addNode('joinParallel', joinParallel, {
      ends: [END, 'delegationBoundary', 'throwRunFailure'], errorHandler: runTermination.onNodeError,
    })
    // A per-thread subgraph includes its parent node name in the checkpoint
    // namespace. Reuse this node when an item switches between batch and solo.
    .addNode('capability', async (state: CapabilityTask, config) => {
      try {
        return await executor.invoke(state, config);
      } catch (cause) {
        // An abort must leave an unfinished Send resumable. A node-level error
        // handler would persist a compensation task and skip that Send.
        if (isGraphBubbleUp(cause) || config.signal?.aborted) throw cause;
        const error = { node: 'capability', error: cause instanceof Error ? cause : new Error(String(cause)) };
        return recoverCapabilityError(state, error) ?? runTermination.onNodeError(state, error);
      }
    }, { ends: [END, 'runSupervisor', 'delegationBoundary', 'joinParallel', 'throwRunFailure'] })
    .addNode('delegationBoundary', createDelegationBoundary(compactContext), {
      ends: ['throwRunFailure'],
      errorHandler: runTermination.onNodeError,
    })
    .addNode('throwRunFailure', runTermination.throwRunFailure)
    .addEdge(START, 'prepare')
    // Every fresh run enters Entry Answer. Native resume uses its checkpoint.
    .addEdge('compactContext', 'captureUserRequest')
    .addEdge('captureUserRequest', 'entryAnswer')
    .addEdge('entryAnswer', END)
    .addEdge('delegationBoundary', 'runSupervisor');

  return graph.compile({
    checkpointer: validateCheckpointInterrupts(config.checkpoint),
  });
}

export type OrchestratorGraph = ReturnType<typeof createOrchestratorGraph>;
