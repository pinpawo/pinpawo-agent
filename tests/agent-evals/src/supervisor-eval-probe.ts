import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { RunnableConfig } from '@langchain/core/runnables';
import { MemorySaver } from '@langchain/langgraph';
import type { CompiledAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createRunSupervisorAgent } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent';
import type { RunSupervisorInput } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';

/** Observe an actual Root reply or checkpoint immediately before its pending Capability executes. */
export function createSupervisorEvalProbe({ model, registry }: { model: BaseChatModel; registry: CompiledAgentRegistry }) {
  const supervisor = createRunSupervisorAgent({ model });
  return { async invoke(input: RunSupervisorInput, options?: RunnableConfig) {
    const graph = createOrchestratorGraph({
      models: { act: model, answer: model }, checkpoint: new MemorySaver(),
      // Preserve this benchmark's original mode, input ID, catalog and factual history.
      runSupervisorRunner: { invoke: (_rootInput, config) => supervisor.invoke(input, config) },
    });
    const config = { ...options, configurable: { ...options?.configurable, registry, thread_id: input.runId } };
    await graph.updateState(config, {
      ...buildOrchestratorRunInput([]), messages: [...input.messages], runId: input.runId,
      workQueue: input.workQueue, workQueueRunId: input.mode === 'boundary' ? input.runId : null,
      runCapabilityDisclosure: input.capabilityDisclosure,
    }, 'delegationBoundary');
    const root = await graph.invoke(null, { ...config, interruptBefore: ['capability'] });
    // Expose the final checklist and the selected item, if any.
    if (!root.workQueue) throw new Error('Supervisor did not return a work queue.');
    return { workQueue: root.workQueue, runPendingDelegation: root.runPendingDelegation,
      messages: root.messages.slice(input.messages.length) };
  } };
}
