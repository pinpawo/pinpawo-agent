import type { LangGraphRunnableConfig } from '@langchain/langgraph';
import type { OrchestratorStateType } from '../state';
import { getInvokeOptions, getInvokeRegistry } from '../runtime/config';
import { createCapabilityCatalog } from '../runSupervisor/capabilityCatalog';
import { createCapabilityExecutor } from './runner';
import type { CapabilityExecutionOptions } from './types';

type RootCapabilityInput = {
  delegationId: string;
  capability: string;
  task: string;
  briefing: string;
};

/** Shared Root execution setup. Callers own the goal, receipt and next graph step. */
export function createRootCapabilityExecutor(options: CapabilityExecutionOptions) {
  const execute = createCapabilityExecutor(options);
  return async <Input extends RootCapabilityInput>(
    state: OrchestratorStateType,
    config: LangGraphRunnableConfig,
    resolve: (capabilityNames: readonly string[]) => { input: Input; userRequest: string },
  ) => {
    const registry = getInvokeRegistry(config);
    const invokeOptions = getInvokeOptions(config);
    const catalog = createCapabilityCatalog({ registry, allowedCapabilityNames: invokeOptions.allowedCapabilityNames });
    const { input, userRequest } = resolve(catalog.capabilityNames);
    // Resolution must stay inside the current invocation's allowed catalog.
    const capability = catalog.capabilityNames.includes(input.capability)
      ? registry.capabilities.find(({ capability }) => capability.name === input.capability) : undefined;
    if (!capability) throw new Error('Capability is no longer available.');
    const authorizationGeneration = registry.authorizationGeneration;
    const execution = await execute({
      capability,
      delegation: { id: input.delegationId, runId: state.runId, taskId: state.taskId,
        userRequest, task: input.task, briefing: input.briefing },
      history: state.messages,
    }, {
      review: {
        authorizations: state.sessionToolAuthorizations.generation === authorizationGeneration
          ? state.sessionToolAuthorizations.records : [],
        hostCapabilities: invokeOptions.reviewCapabilities, policy: invokeOptions.globalReviewPolicy,
      },
      runnableConfig: config,
    });
    return { input, execution, authorizationGeneration };
  };
}
