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

export function createRunSupervisorNode(
  config: Pick<OrchestratorConfig, 'models' | 'defaultCapabilityName' | 'runSupervisorRunner'>,
) {
  const runner = config.runSupervisorRunner ?? createRunSupervisorAgent({
    model: config.models.act, defaultCapabilityName: config.defaultCapabilityName,
  });
  return async (root: OrchestratorStateType, runnableConfig?: RunnableConfig) => {
    const independentReceipt = currentIndependentReceipt(root.messages, root.runId);
    // A plan created or adopted this run stays active across independent detours.
    const ownsPlan = root.runSupervisorState.runId === root.runId;
    const work = ownsPlan ? 'plan' : independentReceipt ? 'once' : root.runEntryWork;
    const budgetReached = runIterationBudgetReached(root, runnableConfig);
    if (!independentReceipt && budgetReached) return new Command({
      update: { messages: [setAgentMessageMetadata(stampAgentMessageCreatedAt(withReplyDeliverables(new AIMessage(
        work === 'once'
          ? '本轮独立任务达到执行步数上限，已结束。'
          : '主流程循环已达到上限，任务尚未验收完成。你可以继续当前任务。',
      ), root.messages, root.runSupervisorState, root.runId, { includeIndependent: true })), { runId: root.runId })], runTerminalError: null },
      goto: END,
    });
    const catalog = createCapabilityCatalog({
      registry: getInvokeRegistry(runnableConfig),
      allowedCapabilityNames: getInvokeOptions(runnableConfig).allowedCapabilityNames,
    });
    const input = buildRunSupervisorInput({ root, catalog, work,
      mode: ownsPlan || independentReceipt ? 'boundary' : 'entry',
      capabilityDisclosure: resolveCapabilityDisclosureState({ current: root.runCapabilityDisclosure, catalog }),
      hint: getAgentRuntimeContext(runnableConfig).hint,
    });
    const result = await runner.invoke(budgetReached ? { ...input, delegationBudgetReached: true } : input, runnableConfig);
    const plan = result.work === 'plan'
      ? { ...result.runSupervisorState, runId: root.runId } : undefined;
    const messages = [...result.messages];
    const reply = messages.at(-1);
    if (AIMessage.isInstance(reply) && !reply.tool_calls?.length) {
      messages[messages.length - 1] = withReplyDeliverables(reply, [...root.messages, ...messages],
        plan ?? root.runSupervisorState, root.runId, { includeIndependent: true });
    }
    // Execution leaves through native Command.PARENT; normal return is the final reply.
    return new Command({
      update: {
        runCapabilityDisclosure: result.capabilityDisclosure,
        // Entering is what the mode records, not committing a plan: a rejected
        // decision still spent this run's Supervisor turn, and re-entering at
        // Entry would repeat it.
        ...(plan && { runSupervisorState: plan }),
        messages,
      },
      goto: END,
    });
  };
}
