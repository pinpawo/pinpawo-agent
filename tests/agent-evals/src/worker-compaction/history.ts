import type { BaseMessage } from '@langchain/core/messages';
import { getAgentMessageDelegationScope, type DelegationMessageScope }
  from '../../../../packages/pet-agent/src/agent/messages';

// The replay fixture already supplied a single work item's transcript.
// This filter only reconstructs the private lane in that historical input.
export function recordedLane(messages: readonly BaseMessage[], lane: DelegationMessageScope['lane']) {
  return messages.filter(message => getAgentMessageDelegationScope(message)?.lane === lane);
}
