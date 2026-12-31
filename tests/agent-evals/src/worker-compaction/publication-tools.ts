import { AsyncLocalStorage } from 'node:async_hooks';
import { ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { getConfig } from '@langchain/langgraph';
import { createAgent as native, createMiddleware, type AnyAgentMiddleware } from 'langchain';
import { getAgentMessageDelegationId } from '../../../../packages/pet-agent/src/agent/messages/metadata';
import { readCapabilityExecutionRecord } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { isDelegationBriefingMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing';
export { createMiddleware };

type Study = {
  arm: 'A' | 'B' | 'C' | 'D';
  publish: (messages: BaseMessage[], draft: string, delegationId: string, lane: `capability:${string}`) => Promise<unknown[]>;
  pending: Map<string, BaseMessage[]>;
};

const study = new AsyncLocalStorage<Study>();

export function withPublication<T>(arm: Study['arm'], publish: Study['publish'], run: () => Promise<T>): Promise<T> {
  return study.run({ arm, publish, pending: new Map() }, run);
}

// Only collect the view after the original Worker middleware has applied
// budget, redaction and tool pairing. Keep the native history tool untouched.
function capture({ pending }: Study) {
  return createMiddleware({
    name: 'EvalPublicationInput',
    wrapModelCall(request, handler) {
      const briefing = request.messages.find(isDelegationBriefingMessage);
      const id = briefing && getAgentMessageDelegationId(briefing);
      if (id) pending.set(id, [request.systemMessage, ...request.messages]);
      return handler(request);
    },
  });
}

// A single selection per actual delivery, reused on every follow-up model
// call in this Supervisor decision. Never mutate the canonical receipt.
function project({ pending, publish }: Study) {
  const copies = new Map<string, ToolMessage>();
  const batch = new Map(pending);
  pending.clear();
  return createMiddleware({
    name: 'EvalPublicationView',
    async wrapModelCall(request, handler) {
      const messages = await Promise.all(request.messages.map(async message => {
        if (!ToolMessage.isInstance(message) || message.name !== 'delegate_capability') return message;
        const id = getAgentMessageDelegationId(message);
        if (!id) return message;
        const view = batch.get(id);
        if (!view) return copies.get(id) ?? message;
        batch.delete(id);
        const record = readCapabilityExecutionRecord(message);
        if (record?.kind !== 'executed' || !record.result.delivery) return message;
        const { text, scope } = record.result.delivery;
        const evidence = await publish(view, text, id, scope.lane);
        if (!evidence.length) return message;
        // The production view can carry the report as a separate AI turn.
        // Add only the study supplement, without duplicating that report.
        const body = { ...JSON.parse(message.text), worker_progress: evidence };
        const projected = new ToolMessage({ ...message, content: JSON.stringify(body) });
        copies.set(id, projected);
        return projected;
      }));
      return handler({ ...request, messages });
    },
  });
}

export function createAgent(options: Parameters<typeof native>[0]) {
  const current = study.getStore();
  if (!current || current.arm === 'A' || getConfig()?.metadata?.evalTurn !== 2) return native(options);
  const supervisor = options.name === 'runSupervisor';
  const tools = supervisor && current.arm === 'B'
    ? options.tools?.filter(t => !('name' in t) || t.name !== 'query_agent_messages') : options.tools;
  const hook = supervisor ? project(current) : capture(current);
  const middleware: AnyAgentMiddleware[] = [...(options.middleware ?? []), hook];
  return native({ ...options, tools, middleware });
}
