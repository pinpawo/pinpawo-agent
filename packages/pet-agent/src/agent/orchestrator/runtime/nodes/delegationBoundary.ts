import { ToolMessage } from '@langchain/core/messages';
import { getAgentMessageMetadata } from '../../../messages';
import { DELEGATE_CAPABILITY_TOOL_NAME } from '../../executionMessages';
import type { createCompactContextNode } from './prepare';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { OrchestratorStateType } from '../../state';
import { getInvokeOptions } from '../config';

/**
 * Run in a separate Root step so cancellation cannot discard the preceding
 * delegation result. The Host owns pending input and may abort this invocation;
 * its next fresh input follows the existing Entry / continue path.
 */
export function createDelegationBoundary(compactContext: ReturnType<typeof createCompactContextNode>) {
  return async function delegationBoundary(state: OrchestratorStateType, config?: RunnableConfig) {
    config?.signal?.throwIfAborted();
    await getInvokeOptions(config).onDelegationComplete?.();
    config?.signal?.throwIfAborted();

    const direct = state.runDirectDelegation;
    if (direct) {
      if (direct.phase !== 'settled') throw new Error('Direct delegation reached its boundary without a result.');
      return compactContext(state, config, direct.initialInputTokens);
    }
    const settled = [...state.messages].reverse().find(message => ToolMessage.isInstance(message)
      && message.name === DELEGATE_CAPABILITY_TOOL_NAME
      && getAgentMessageMetadata(message).runId === state.runId);
    const tokens = settled && getAgentMessageMetadata(settled).capabilityInitialInputTokens;
    return compactContext(state, config, typeof tokens === 'number' ? tokens : undefined);
  };
}
