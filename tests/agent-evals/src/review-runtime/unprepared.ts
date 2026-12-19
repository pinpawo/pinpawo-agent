// Crash controls run the native compiled Root without its fresh-input wrapper.
import { mock } from 'node:test';
import { createOrchestratorGraph as create, type OrchestratorConfig } from '@pinpawo/pet-agent';
import { StateGraph } from '@langchain/langgraph';
import { readCapabilityExecutionPairs } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
export * from '@pinpawo/pet-agent';

// Bypass the Root input wrapper, keeping Host admission and getState intact.
function withoutPreparation(config: OrchestratorConfig) {
  const compile = mock.method(StateGraph.prototype, 'compile');
  try {
    const graph = create(config);
    const root = compile.mock.calls.find(c => c.result?.nodes === graph.nodes)?.result;
    if (!root) throw new Error('Compiled Root not observed');
    return { ...graph, stream: root.stream.bind(root) as typeof graph.stream };
  } finally {
    compile.mock.restore();
  }
}

export function createOrchestratorGraph(config: OrchestratorConfig) {
  const graph = withoutPreparation(config);
  if (process.argv[2] !== 'carry') return graph;
  const stream: typeof graph.stream = async (input, options) => {
    if (input && 'runId' in input && Array.isArray(input.messages)) {
      // The crash fixture has one fan-out and no earlier delegations in this run.
      // Reproduce the former manual carry on top of the uncompensated graph.
      const { values, tasks } = await graph.getState({ configurable: options?.configurable });
      if (tasks.some(t => t.name === 'capability')) {
        const pairs = readCapabilityExecutionPairs(values.messages).filter(p => p.metadata.runId === values.runId);
        input = { ...input, messages: [...pairs.flatMap(p => [p.callMessage, p.resultMessage]), ...input.messages] };
      }
    }
    return graph.stream(input, options);
  };
  return { ...graph, stream };
}
