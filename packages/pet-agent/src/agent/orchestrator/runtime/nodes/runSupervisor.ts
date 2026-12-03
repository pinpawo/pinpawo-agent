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
import { getInvokeOptions, getInvokeRegistry } from '../config';
import { runIterationBudgetReached } from '../guards/runIterationBudget';
import { getAgentRuntimeContext } from '../../../../runtime/context';
import { currentIndependentReceipt } from '../../executionMessages';
import { withReplyDeliverables } from '../../replyDeliverables';

export function createRunSupervisorNode(config: OrchestratorConfig) {
  const runner = config.runSupervisorRunner ?? createRunSupervisorAgent({
    model: config.models.act, defaultCapabilityName: config.defaultCapabilityName,
  });
  return async (root: OrchestratorStateType, runnableConfig?: RunnableConfig) => {
    const independentReceipt = currentIndependentReceipt(root.messages, root.runId, root.taskId);
    // A settled independent invocation can only reply, not spend another delegation.
    if (!independentReceipt && runIterationBudgetReached(root, runnableConfig)) return new Command({
      update: { messages: [setAgentMessageMetadata(stampAgentMessageCreatedAt(withReplyDeliverables(new AIMessage(
        '主流程循环已达到上限，任务尚未验收完成。你可以继续当前任务。',
      ), root.messages, root.runSupervisorState, root.runId)), { runId: root.runId, taskId: root.taskId })], runTerminalError: null },
      goto: END,
    });
    const catalog = createCapabilityCatalog({
      registry: getInvokeRegistry(runnableConfig),
      allowedCapabilityNames: getInvokeOptions(runnableConfig).allowedCapabilityNames,
    });
    const input = buildRunSupervisorInput({ root, catalog, onceSettled: Boolean(independentReceipt),
      capabilityDisclosure: resolveCapabilityDisclosureState({ current: root.runCapabilityDisclosure, catalog }),
      hint: getAgentRuntimeContext(runnableConfig).hint,
    });
    const result = await runner.invoke(input, runnableConfig);
    const isOnce = input.work === 'once' || result.work === 'once';
    const plan = isOnce ? root.runSupervisorState : { ...result.runSupervisorState, runId: root.runId };
    const messages = [...result.messages];
    const reply = messages.at(-1);
    if (AIMessage.isInstance(reply) && !reply.tool_calls?.length) {
      messages[messages.length - 1] = withReplyDeliverables(reply, [...root.messages, ...messages], plan, root.runId, isOnce ? independentReceipt?.record ?? null : undefined);
    }
    // Execution leaves through native Command.PARENT; normal return is the final reply.
    return new Command({
      update: {
        runCapabilityDisclosure: result.capabilityDisclosure,
        // Entering is what the mode records, not committing a plan: a rejected
        // decision still spent this run's Supervisor turn, and re-entering at
        // Entry would repeat it.
        ...(isOnce ? {} : { runSupervisorState: plan }),
        messages,
      },
      goto: END,
    });
  };
}
