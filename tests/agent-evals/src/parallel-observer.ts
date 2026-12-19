import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import {
  getAgentMessageDelegationId, getAgentMessageDelegationScope, getAgentMessageMetadata, getAgentMessageRunId,
} from '../../../packages/pet-agent/src/agent/messages';
import { readLlmResultTokenUsage } from './prompt-eval-usage';

export type ParallelCall = {
  role: 'worker' | 'supervisor';
  modelRunId: string;
  runId?: string;
  delegationId?: string;
  desk?: string;
  start: number;
  end: number;
  status: 'started' | 'completed' | 'error';
  tokens: number;
  usageKnown: boolean;
  tools: { name: string; args: unknown; id?: string }[];
  publicIds: string[];
  privateIds: string[];
  /** Synthetic receipt codes actually visible in this request, including projected history. */
  visibleCodes: string[];
};

/** Per-trial model requests. Parallel branches can finish in any order. */
export function parallelObserver() {
  const calls: ParallelCall[] = [];
  const active = new Map<string, ParallelCall>();
  const desks = new Map<string, string>();
  const receipts = new Map<string, string>();

  function finish(id: string, status: 'completed' | 'error') {
    const call = active.get(id);
    if (call) {
      call.end = performance.now();
      call.status = status;
      active.delete(id);
    }
    return call;
  }

  const callback = BaseCallbackHandler.fromMethods({
    handleChatModelStart(_llm, batches, modelRunId, _parent, _extra, _tags, metadata = {}) {
      const start = performance.now();
      const messages = batches.flat();
      const briefing = messages.filter(m => getAgentMessageMetadata(m).source === 'delegation_briefing').at(-1);
      const delegationId = briefing ? getAgentMessageDelegationId(briefing) : undefined;
      if (!delegationId && metadata.frameworkComponent !== 'run_supervisor') return;
      const publicIds = new Set<string>();
      const privateIds = new Set<string>();
      for (const m of messages) {
        const scope = getAgentMessageDelegationScope(m);
        if (scope) {
          privateIds.add(scope.delegationId);
          desks.set(scope.delegationId, scope.lane.slice('capability:'.length));
        }
        if (!m.id) continue;
        // Projected results from previous turns retain the native receipt ID.
        if (ToolMessage.isInstance(m) && m.name === 'delegate_capability' && m.artifact?.kind === 'executed') {
          receipts.set(m.id, m.artifact.execution.delegationId);
        }
        const id = receipts.get(m.id);
        if (id) publicIds.add(id);
      }
      const call: ParallelCall = {
        role: delegationId ? 'worker' : 'supervisor', modelRunId,
        runId: briefing ? getAgentMessageRunId(briefing) ?? undefined
          : typeof metadata.runId === 'string' ? metadata.runId : undefined,
        ...(delegationId && { delegationId, desk: desks.get(delegationId) }),
        start, end: start, status: 'started', tokens: 0, usageKnown: false, tools: [],
        publicIds: [...publicIds], privateIds: [...privateIds],
        // Escaped whitespace in JSON receipts can touch either end of a code.
        visibleCodes: [...new Set(messages.flatMap(m => m.text.replace(/\\[nrt]/g, ' ')
          .match(/(?<![A-Za-z0-9-])WH-[0-9A-F]{8}(?![A-Za-z0-9-])/g) ?? []))],
      };
      calls.push(call);
      active.set(modelRunId, call);
    },
    handleLLMEnd(output, id) {
      const call = finish(id, 'completed');
      if (!call) return;
      const usage = readLlmResultTokenUsage(output);
      call.tokens = usage?.totalTokens ?? 0;
      call.usageKnown = usage !== null;
      for (const gen of output.generations.flat()) {
        if (!('message' in gen)) continue;
        const message = gen.message as BaseMessage;
        if (!AIMessage.isInstance(message)) continue;
        for (const tool of message.tool_calls ?? []) {
          call.tools.push({ name: tool.name, args: structuredClone(tool.args), id: tool.id });
          if (call.delegationId && tool.name.startsWith('issue_')) {
            call.desk = tool.name.slice('issue_'.length);
            desks.set(call.delegationId, call.desk);
          }
        }
      }
    },
    handleLLMError(_error, id) { finish(id, 'error'); },
  });
  callback.awaitHandlers = true;
  return { callback, calls };
}
