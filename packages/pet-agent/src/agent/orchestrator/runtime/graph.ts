import { AIMessage, RemoveMessage } from '@langchain/core/messages';
import { StateGraph, START, END, isGraphBubbleUp } from '@langchain/langgraph';
import type { InteropZodObject } from '@langchain/core/utils/types';
import { agentRuntimeContextSchema } from '../../../runtime/context';
import { getAgentMessageMetadata } from '../../messages';
import { DELEGATE_CAPABILITY_TOOL_NAME } from '../executionMessages';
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
import { validateCheckpointInterrupts } from '../../../runtime/validateCheckpointInterrupts';
import { readPendingInterrupt } from '../interrupt/readPendingInterrupt';
import { dispatchParallel, joinParallel, settledTaskIds, type CapabilityTask } from './parallelDelegations';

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
        // Let the caller settle an explicit stop after the stream closes.
        // A node-level error handler would schedule a failure during cleanup.
        if (isGraphBubbleUp(cause) || config.signal?.aborted) throw cause;
        const error = { node: 'capability', error: cause instanceof Error ? cause : new Error(String(cause)) };
        return recoverCapabilityError(state, error, config)
          ?? runTermination.onNodeError(state, error);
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

  const root = graph.compile({ checkpointer: validateCheckpointInterrupts(config.checkpoint, readPendingInterrupt) });
  type Input = Parameters<typeof root.invoke>[0];
  type Options = NonNullable<Parameters<typeof root.invoke>[1]>;

  async function closeTurn({ configurable }: Pick<Options, 'configurable'>, reason: 'stop' | 'fresh') {
    const snapshot = await getState({ configurable });
    const { tasks, values } = snapshot;
    if (!tasks.length && !values.runPendingDelegation) return;
    // A crash can leave a completed Send beside an unfinished Worker. Commit
    // those writes before new input replaces the tasks. Never close a live form.
    if (reason === 'fresh') {
      if (readPendingInterrupt(snapshot)) throw new Error('Resolve the pending review before starting a new turn.');
      if (!tasks.some(task => task.name === 'capability' || task.name === 'parallel')) return;
    }
    // A solo handoff or a batch stopped before fan-out has no receipt.
    // Completed branches already end in a tool result and must stay paired.
    const last = values.messages?.at(-1);
    const owner = last && getAgentMessageMetadata(last);
    const orphanId = owner?.source === 'supervisor' && owner.runId === values.runId
      && AIMessage.isInstance(last) && last.tool_calls?.some(call => call.name === DELEGATE_CAPABILITY_TOOL_NAME)
      && last.id;
    // Apply completed writes and close the handoff in one native update.
    // The capability writer has no static successor and runs no node code.
    await root.updateState({ configurable }, {
      runPendingDelegation: null,
      ...(orphanId && { messages: [new RemoveMessage({ id: orphanId })] }),
    }, 'capability');
  }

  const endRun = (options: Pick<Options, 'configurable'>) => closeTurn(options, 'stop');
  async function prepareInput(input: Input, options?: Options) {
    if (input && 'runId' in input && Array.isArray(input.messages)) await closeTurn(options ?? {}, 'fresh');
    return input;
  }

  const getState: typeof root.getState = async (...args) => {
    const snapshot = await root.getState(...args);
    const settled = settledTaskIds(snapshot);
    if (!settled.size) return snapshot;
    return { ...snapshot, tasks: snapshot.tasks.map(task => settled.has(task.id)
      ? { ...task, interrupts: [] } : task) };
  };
  const invoke: typeof root.invoke = async (input, options) => root.invoke(await prepareInput(input, options), options);
  const stream: typeof root.stream = async (input, options) => root.stream(await prepareInput(input, options), options);
  return {
    nodes: root.nodes, invoke, stream, getState, endRun,
    getStateHistory: root.getStateHistory.bind(root),
    updateState: root.updateState.bind(root),
  };
}

export type OrchestratorGraph = ReturnType<typeof createOrchestratorGraph>;
