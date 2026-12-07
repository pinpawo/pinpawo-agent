import { AIMessage, type BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { Annotation, END, START, StateGraph, type LangGraphRunnableConfig } from '@langchain/langgraph';
import type { CapabilityExecutionResult } from './types';
import { readMessageToolCallIds } from '../../../utils/messages';
import { getAgentMessageMetadata } from '../../messages';

/** Keep complete native exchanges in child history order, including linked attachments. */
function privateToolExchanges(messages: readonly BaseMessage[], excludedIds: ReadonlySet<string>) {
  const retained: BaseMessage[] = [];
  const usedCalls = new Set(messages.filter(message => message.id && excludedIds.has(message.id))
    .flatMap(readMessageToolCallIds));
  for (let index = 0; index < messages.length;) {
    const call = messages[index++]!;
    if (!AIMessage.isInstance(call) || !call.tool_calls?.length) continue;
    const expected = new Set(readMessageToolCallIds(call));
    const seen = new Set<string>();
    const group = [call] as BaseMessage[];
    let valid = expected.size === call.tool_calls.length && !call.invalid_tool_calls?.length;
    while (index < messages.length) {
      const next = messages[index]!;
      if (ToolMessage.isInstance(next)) {
        if (!expected.has(next.tool_call_id) || seen.has(next.tool_call_id)) valid = false;
        seen.add(next.tool_call_id);
      } else {
        const attachmentId = getAgentMessageMetadata(next).toolResultAttachmentCallId;
        if (!HumanMessage.isInstance(next) || typeof attachmentId !== 'string' || !seen.has(attachmentId)) break;
      }
      group.push(next);
      index++;
    }
    if (!valid || seen.size !== expected.size || [...expected].some(id => usedCalls.has(id))
      || group.some(message => !message.id || excludedIds.has(message.id)
        || getAgentMessageMetadata(message).runtimeNotice === 'subagent_budget')) continue;
    retained.push(...group);
    for (const callId of expected) usedCalls.add(callId);
  }
  return retained;
}

function withinContinuationLimit(messages: readonly BaseMessage[]) {
  // Bound retained history even if no model window is configured.
  try {
    const payloadBytes = messages.reduce((total, message) =>
      total + Buffer.byteLength(JSON.stringify(message.toDict())), 0);
    return payloadBytes <= 512 * 1024;
  } catch {
    return false;
  }
}

/** Export only eligible Worker messages from the just-settled invocation. */
export function collectWorkerToolHistory(messages: readonly BaseMessage[], excludedInput: readonly BaseMessage[]) {
  const retained = privateToolExchanges(messages, new Set(excludedInput.map(message => message.id!)));
  if (retained.length && withinContinuationLimit(retained)) return retained;
}

/** Admit only bounded, complete native exchanges into the fresh Worker input. */
export function projectWorkerToolHistory(messages: readonly BaseMessage[]) {
  if (!messages.length) return;
  const ids = new Set(messages.map(message => message.id));
  if (ids.size !== messages.length || !withinContinuationLimit(messages)) return;
  // Reject the scoped input if a pair or attachment is incomplete.
  const eligible = privateToolExchanges(messages, new Set<string>());
  if (eligible.length === messages.length) return eligible;
}

export type WorkerHistory = { delegationId: string; messages: BaseMessage[] };

const executionResult = { result: Annotation<CapabilityExecutionResult>() };
const WorkerState = Annotation.Root({
  context: Annotation<{ key: string; history?: WorkerHistory }>({
    default: () => ({ key: '' }),
    reducer: (current, update) => update.history || current.key !== update.key ? update : current,
  }),
  ...executionResult,
});
const WorkerOutput = Annotation.Root(executionResult);

/** One active work context in the thread's native Worker namespace. */
export async function runWorkerWithHistory(
  key: string,
  delegationId: string,
  config: LangGraphRunnableConfig | undefined,
  execute: (history: WorkerHistory | undefined, config?: LangGraphRunnableConfig) =>
    Promise<{ result: CapabilityExecutionResult; privateMessages?: BaseMessage[] }>,
): Promise<CapabilityExecutionResult> {
  const graph = new StateGraph({ stateSchema: WorkerState, output: WorkerOutput })
    .addNode('executeWorker', async ({ context }, workerConfig) => {
      // The inner agent remains per-invocation. Only settled exchanges carry over,
      // while its tools, model budget and native approval are local to this call.
      const { result, privateMessages } = await execute(context.history, workerConfig);
      return { result, context: { key, history: { delegationId, messages: privateMessages ?? [] } } };
    })
    .addEdge(START, 'executeWorker')
    .addEdge('executeWorker', END)
    .compile({ checkpointer: true });
  const snapshot = await graph.invoke({ context: { key } }, config);
  return snapshot.result;
}
