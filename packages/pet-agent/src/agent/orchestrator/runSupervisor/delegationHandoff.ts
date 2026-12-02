import type { BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { mergeCapabilityDisclosure } from './capabilityDisclosure';
import { supervisorControlContext } from './input';
import { delegateCapabilityDefinition } from './protocol';
import type { RunSupervisorInput } from './runner';
import { supervisorWorkMessages } from './workMessages';
import { acceptanceGoal, currentSupervisorTask, type SupervisorAgentState } from './state';
import { bindDelegationRequest } from './delegationRequest';

/** Supervisor tool: select the item and hand off. Only Root runs the Capability. */
export function createSupervisorDelegationHandoff(input: RunSupervisorInput, messageCount: number) {
  const context = supervisorControlContext(input);
  return tool((_args, runtime: ToolRuntime<SupervisorAgentState & { messages: BaseMessage[] }>) => {
    const { state } = runtime;
    const plan = state.runSupervisorState;
    const item = currentSupervisorTask(plan);
    const messages = supervisorWorkMessages(context, state.messages.slice(messageCount), true);
    if (item) bindDelegationRequest(messages.at(-1)!, item, acceptanceGoal(plan), true);
    return new Command({ graph: Command.PARENT, goto: 'capability', update: {
      runSupervisorState: plan,
      runCapabilityDisclosure: mergeCapabilityDisclosure(input.capabilityDisclosure, state.disclosedCapabilityNames),
      messages,
    } });
  }, delegateCapabilityDefinition);
}
