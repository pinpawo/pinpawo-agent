import { AIMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata, stampAgentMessageCreatedAt } from '../../../messages';
import { Command, END, Send } from '@langchain/langgraph';
import { DELEGATE_CAPABILITY_TOOL_NAME } from '../../executionMessages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { createCapabilityCatalog } from '../../runSupervisor/capabilityCatalog';
import { createRunSupervisorAgent } from '../../runSupervisor/agent';
import { resolveCapabilityDisclosureState } from '../../runSupervisor/capabilityDisclosure';
import type { StructuredTool } from '@langchain/core/tools';
import { buildRunSupervisorInput } from '../../runSupervisor/input';
import type { OrchestratorStateType } from '../../state';
import type { OrchestratorConfig } from '../../types';
import { getInvokeOptions, getInvokeRegistry } from '../config';
import { runIterationBudgetReached } from '../guards/runIterationBudget';
import { getAgentRuntimeContext } from '../../../../runtime/context';
import { attachReplyDeliverables, withReplyDeliverables } from '../../replyDeliverables';

export function createRunSupervisorNode(config: OrchestratorConfig, delegateCapabilityTool?: StructuredTool) {
  const runner = config.runSupervisorRunner ?? createRunSupervisorAgent({
    model: config.models.act, defaultCapabilityName: config.defaultCapabilityName, delegateCapabilityTool,
  });
  return async (root: OrchestratorStateType, runnableConfig?: RunnableConfig) => {
    const direct = root.runDirectDelegation;
    // A settled delegation only needs a reply; it cannot spend another execution.
    if (direct?.phase !== 'settled' && runIterationBudgetReached(root, runnableConfig)) return new Command({
      update: { messages: [setAgentMessageMetadata(stampAgentMessageCreatedAt(withReplyDeliverables(new AIMessage(
        '主流程循环已达到上限，任务尚未验收完成。你可以继续当前任务。',
      ), root.messages, root.runSupervisorState, root.runId)), { runId: root.runId, taskId: root.taskId })], runTerminalError: null },
      goto: END,
    });
    // A fully specified handoff is one Supervisor execution, not a planning turn.
    if (direct?.phase === 'pending') {
      const target = root.runDelegationTarget;
      if (!target) throw new Error('Direct delegation requires a selected item.');
      // Use ToolNode's addressed call input. Keep the original Entry call id
      // and provider message intact; no synthetic assistant turn is persisted.
      return new Command({ goto: new Send('capability', {
        ...root,
        lg_tool_call: {
          name: DELEGATE_CAPABILITY_TOOL_NAME, id: target.callId, args: { briefing: direct.briefing },
        },
      }) });
    }
    const catalog = createCapabilityCatalog({
      registry: getInvokeRegistry(runnableConfig),
      allowedCapabilityNames: getInvokeOptions(runnableConfig).allowedCapabilityNames,
    });
    const input = buildRunSupervisorInput({ root, catalog,
      capabilityDisclosure: resolveCapabilityDisclosureState({ current: root.runCapabilityDisclosure, catalog }),
      hint: getAgentRuntimeContext(runnableConfig).hint,
    });
    const result = await runner.invoke(input, runnableConfig);
    const plan = { ...result.runSupervisorState, runId: root.runId };
    const messages = [...result.messages];
    const reply = messages.at(-1);
    if (AIMessage.isInstance(reply) && !reply.tool_calls?.length) {
      messages[messages.length - 1] = direct?.phase === 'settled'
        ? attachReplyDeliverables(reply, direct.status === 'returned' ? direct.deliverables : [])
        : withReplyDeliverables(reply, [...root.messages, ...messages], plan, root.runId);
    }
    // Execution leaves through native Command.PARENT; normal return is the final reply.
    return new Command({
      update: {
        // Direct work never takes ownership of the saved plan or its disclosure.
        ...(direct ? { runDirectDelegation: null } : {
          runCapabilityDisclosure: result.capabilityDisclosure,
          // Record that Supervisor was entered even when no plan was accepted.
          runSupervisorState: plan,
        }),
        messages,
      },
      goto: END,
    });
  };
}
