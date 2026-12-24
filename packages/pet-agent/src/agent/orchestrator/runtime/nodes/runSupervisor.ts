import { AIMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata, stampAgentMessageCreatedAt } from '../../../messages';
import { Command, END } from '@langchain/langgraph';
import type { RunnableConfig } from '@langchain/core/runnables';
import { createCapabilityCatalog } from '../../runSupervisor/capabilityCatalog';
import { createRunSupervisorAgent } from '../../runSupervisor/agent';
import { resolveCapabilityDisclosureState } from '../../runSupervisor/capabilityDisclosure';
import { buildRunSupervisorInput } from '../../runSupervisor/input';
import type { OrchestratorStateType } from '../../state';
import type { OrchestratorConfig } from '../../types';
import { getInvokeOptions, getInvokeRegistry, workerOwner } from '../config';
import { runIterationBudgetReached } from '../guards/runIterationBudget';
import { ORCHESTRATOR_MAX_ITERATIONS } from '../constants';
import { getAgentRuntimeContext } from '../../../../runtime/context';
import { withReplyDeliverables } from '../../replyDeliverables';

export function createRunSupervisorNode(
  config: Pick<OrchestratorConfig, 'models' | 'defaultCapabilityName' | 'runSupervisorRunner'
    | 'contextWindowTokens' | 'generationReserveTokens'>,
) {
  const runner = config.runSupervisorRunner ?? createRunSupervisorAgent({
    model: config.models.act, defaultCapabilityName: config.defaultCapabilityName,
    inputBudgetTokens: config.contextWindowTokens && Math.max(1, config.contextWindowTokens - (config.generationReserveTokens ?? 0)),
  });
  return async (root: OrchestratorStateType, runnableConfig?: RunnableConfig) => {
    const budgetReached = runIterationBudgetReached(root, runnableConfig);
    const catalog = createCapabilityCatalog({
      registry: getInvokeRegistry(runnableConfig),
      allowedCapabilityNames: getInvokeOptions(runnableConfig).allowedCapabilityNames,
    });
    const input = buildRunSupervisorInput({ root, catalog,
      mode: root.runSupervisorState.runId === root.runId ? 'boundary' : 'entry',
      capabilityDisclosure: resolveCapabilityDisclosureState({ current: root.runCapabilityDisclosure, catalog }),
      hint: getAgentRuntimeContext(runnableConfig).hint,
    });
    const result = await runner.invoke({
      ...input, workerOwner: workerOwner(runnableConfig),
      remainingDelegations: Math.max(0, ORCHESTRATOR_MAX_ITERATIONS - root.runIterationCount),
      ...(budgetReached && { delegationBudgetReached: true }),
    }, runnableConfig);
    const plan = result.runSupervisorState;
    const messages = [...result.messages];
    const reply = messages.at(-1);
    if (AIMessage.isInstance(reply) && !reply.tool_calls?.length) {
      messages[messages.length - 1] = withReplyDeliverables(reply, [...root.messages, ...messages],
        plan, root.runId);
    }
    // Execution leaves through native Command.PARENT; normal return is the final reply.
    return new Command({
      update: {
        runCapabilityDisclosure: result.capabilityDisclosure,
        runSupervisorState: plan,
        messages,
      },
      goto: END,
    });
  };
}
