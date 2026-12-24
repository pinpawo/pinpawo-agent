import { createHash } from 'node:crypto';
import type { WorkerBatch } from './batches';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import type { Command } from '@langchain/langgraph';
import { z } from 'zod';
import {
  getAgentMessageLane, getAgentMessageMetadata, queryAgentMessages, setAgentMessageMetadata,
  toolProtocolSafeMessages, type DelegationMessageScope,
} from '../../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import type { WorkQueue } from '../../../../packages/pet-agent/src/agent/workQueue/queue';
import type { RunSupervisorInput } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import { readMessageToolCalls } from '../../../../packages/pet-agent/src/utils/messages';

// These fixtures only exercise tools with synthetic, shareable arguments and text.
export const sources = new Set(['register_shipment', 'read_manifest', 'issue_north', 'issue_east', 'issue_west', 'inspect_manifest']);
const publish = 'publish_evidence';

export function receipts(messages: BaseMessage[], scope: DelegationMessageScope) {
  const rows = toolProtocolSafeMessages(queryAgentMessages(messages).delegation(scope).select().messages);
  return batchReceipts(rows);
}

export function batchReceipts(rows: BaseMessage[]) {
  return rows.flatMap((message, i) => {
    if (!AIMessage.isInstance(message)) return [];
    const results = new Map<string, ToolMessage>();
    for (let j = i + 1; ToolMessage.isInstance(rows[j]); j++) {
      const result = rows[j] as ToolMessage;
      results.set(result.tool_call_id, result);
    }
    return readMessageToolCalls(message).flatMap(call => {
      const result = results.get(call.id);
      if (!result?.id || (result.name && result.name !== call.name)
        || getAgentMessageMetadata(result).runtimeNotice === 'subagent_budget') return [];
      return [{ call, result, id: result.id, batch: i }];
    });
  });
}

export type Receipt = ReturnType<typeof receipts>[number];

export function pair({ call, result }: Receipt) {
  return { tool: call.name, args: call.args, status: result.status, output: result.text, call_id: call.id };
}

export type Capture = (rows: Receipt[], response: ToolMessage) => Command;

// B and C share the exact same model-facing tool and selection logic.
export function publicationTool(scope: DelegationMessageScope, capture?: Capture) {
  return tool(({ tool: name, occurrences }, runtime: ToolRuntime<{ messages: BaseMessage[] }>) => {
    const matches = receipts(runtime.state.messages, scope).filter(row => sources.has(name) && row.call.name === name);
    const rows = matches.filter((_, i) => !occurrences || occurrences.includes(i + 1));
    const message = new ToolMessage({
      name: publish, tool_call_id: runtime.toolCallId!,
      content: JSON.stringify({ selected: rows.length, available: matches.length }),
      ...(!capture && { artifact: { ids: rows.map(row => row.id) } }),
    });
    return capture ? capture(rows, message) : message;
  }, {
    name: publish,
    description: 'Attach useful existing tool results to this delivery as evidence. Does not rerun the tool.',
    schema: z.object({
      tool: z.string().min(1).describe('Name of a tool already executed in this delegation.'),
      occurrences: z.array(z.number().int().positive()).optional()
        .describe('One-based occurrence numbers for this tool. Omit for all results so far.'),
    }).strict(),
  });
}

export function published(messages: BaseMessage[], scope: DelegationMessageScope) {
  const records = receipts(messages, scope);
  const ids = new Set(records.flatMap(({ call, result }) =>
    call.name === publish && result.status !== 'error' ? result.artifact?.ids ?? [] : []));
  return records.filter(row => sources.has(row.call.name) && ids.has(row.id)).map(pair);
}

type Origin = { workItemId: string; capability: string; task: string };
type Pairs = ReturnType<typeof published>;
export type WorkerProgress = { text: string; pairs: Pairs };
type RecordBody = { scope: DelegationMessageScope; pairs?: Pairs; worker_progress?: (WorkerProgress | WorkerBatch)[] };

export function boundary(workdir: string | undefined, generation: string) {
  return createHash('sha256').update(JSON.stringify([workdir ?? null, generation])).digest('hex');
}

export function evidenceMessages(execution: { delivery: { scope: DelegationMessageScope } | null;
  publishedEvidence?: Pairs; publishedProgress?: RecordBody['worker_progress'] }, input: Origin, owner: string) {
  const { delivery, publishedEvidence: pairs, publishedProgress: worker_progress } = execution;
  if (!delivery || !(pairs?.length || worker_progress?.length)) return [];
  const { scope } = delivery;
  return [setAgentMessageMetadata(new HumanMessage({
    id: 'evidence:' + scope.delegationId, content: JSON.stringify({ scope, pairs, worker_progress }),
  }), {
    lane: 'evidence', synthetic: true, source: 'worker_publication', owner,
    workItemId: input.workItemId, capability: input.capability, task: input.task,
    runId: scope.runId, delegationId: scope.delegationId,
  })];
}

type Query = ReturnType<typeof queryAgentMessages>;
type Selection = { evidence(accept: (message: BaseMessage) => boolean): Query };

export function history(input: RunSupervisorInput & { owner: string }, queue: WorkQueue) {
  const allowed = (message: BaseMessage) => {
    const meta = getAgentMessageMetadata(message);
    return meta.source === 'worker_publication' && meta.owner === input.owner
      && queue.list().some(item => item.id === meta.workItemId
        && item.objective === meta.task && item.capability === meta.capability
        && input.catalog.capabilityNames.includes(item.capability));
  };
  const query = queryAgentMessages(input.messages) as Query & Selection;
  const visible = query.evidence(allowed);
  if (!visible.select().messages.length) return;
  const latest = new Map(readCapabilityExecutions(input.messages)
    .map(({ execution }) => [execution.workItemId, execution.delegationId]));
  // A plan edit can change visibility while this Supervisor invocation is active.
  return (id?: string, full = false) => visible.select().messages.flatMap(m => {
    const { scope, pairs, worker_progress } = JSON.parse(m.text) as RecordBody;
    if (id && scope.delegationId !== id) return [];
    const current = scope.runId === input.runId && latest.get(String(getAgentMessageMetadata(m).workItemId)) === scope.delegationId;
    const compact = (text: string) => text.length > 1024 ? text.slice(0, 512) + '\n[…truncated…]\n' + text.slice(-512) : text;
    const render = (rows: Pairs) => full ? rows : rows.map(({ call_id, output, ...pair }) => ({
      ...pair, output: compact(output),
    }));
    return [{ scope, period: current ? 'current' : 'previous',
      pairs: pairs && render(pairs),
      worker_progress: full ? worker_progress : worker_progress?.map(note => 'results' in note
        ? { message: note.message, results: note.results.map(r => ({ ...r, content: compact(r.content) })) }
        : { text: note.text, pairs: render(note.pairs) }),
    }];
  });
}

export function withoutEvidence(messages: BaseMessage[]) {
  return messages.filter(message => getAgentMessageLane(message) !== 'evidence');
}
