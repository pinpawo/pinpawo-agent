import type { BaseMessage } from '@langchain/core/messages';
import { z } from 'zod/v4';
import { setAgentMessageMetadata } from '../../messages';
import { readCapabilityExecutionCall } from '../executionMessages';
import { SupervisorDecisionError } from './controlContext';
import { supervisorWorkItemSchema, type SupervisorWorkItem } from './state';

const requestSchema = z.object({
  item: supervisorWorkItemSchema.pick({ id: true, capability: true, objective: true }),
  userRequest: z.string().min(1),
  planned: z.boolean(),
}).strict();

type DelegationRequest = z.infer<typeof requestSchema>;

/** Bind the chosen input to the existing native tool call, not another Root checkpoint channel. */
export function bindDelegationRequest(
  message: BaseMessage, item: SupervisorWorkItem, userRequest: string, planned: boolean,
) {
  if (!readCapabilityExecutionCall(message)) throw new Error('Expected a Capability call for delegation.');
  const { id, capability, objective } = item;
  return setAgentMessageMetadata(message, {
    delegationRequest: { item: { id, capability, objective }, userRequest, planned } satisfies DelegationRequest,
  });
}

export function readDelegationRequest(message: BaseMessage | undefined) {
  const invocation = message && readCapabilityExecutionCall(message);
  if (!invocation) throw new Error('Expected the native Capability call.');
  if (invocation.metadata.delegationRequest === undefined) {
    throw new SupervisorDecisionError('There is no planned task to execute.');
  }
  const request = requestSchema.parse(invocation.metadata.delegationRequest);
  return { ...invocation, request };
}
