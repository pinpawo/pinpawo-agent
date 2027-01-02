import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { AIMessage, isBaseMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { RunnableLambda } from '@langchain/core/runnables';
import { isCommand } from '@langchain/langgraph';
import { getAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages/metadata';
import { isDelegationBriefingMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing';
import { readLlmResultTokenUsage } from '../prompt-eval-usage';

// Snapshot model-visible content, never the graph state, provider options, headers or tool artifacts.
function message(m: BaseMessage) {
  const { source, delegationId, lane } = getAgentMessageMetadata(m);
  return {
    type: m.type, id: m.id, lane, name: m.name, content: m.content, source: source ?? m.additional_kwargs?.lc_source, delegationId,
    ...(AIMessage.isInstance(m) && { tool_calls: m.tool_calls, invalid_tool_calls: m.invalid_tool_calls }),
    ...(ToolMessage.isInstance(m) && { tool_call_id: m.tool_call_id, status: m.status }),
  };
}

type Emit = (event: string, fields: Record<string, unknown>) => void;

function localCallback(emit: Emit) {
  const delegations = new Map<string, unknown>();
  const callback = BaseCallbackHandler.fromMethods({
    handleChainStart(_chain, _input, id, _parent, _tags, meta, _type, name) {
      if (name === 'capability' && meta?.langgraph_node === name) delegations.set(id, meta.evalTurn);
    },
    handleChainError(_error, id) {
      delegations.delete(id);
    },
    handleChainEnd(output, id) {
      if (!delegations.has(id)) return;
      const turn = delegations.get(id);
      delegations.delete(id);
      if (!isCommand(output)) return;
      // The Supervisor tool only requests work. Root writes the receipt alongside Evidence.
      const messages = (output.update as { messages?: BaseMessage[] } | undefined)?.messages;
      const receipt = messages?.find(m => ToolMessage.isInstance(m) && m.name === 'delegate_capability'
        && m.artifact?.kind === 'executed');
      if (receipt) emit('delegation.receipt', { id, turn, output: { type: 'command', messages: [message(receipt)] } });
    },
    handleChatModelStart(_llm, [messages], id, parent, _extra, _tags, meta) {
      const role = meta?.evalWorkerHandoff ? 'handoff' : meta?.lc_source === 'summarization' ? 'summary'
        : messages.some(isDelegationBriefingMessage) ? 'worker' : 'root';
      emit('model.start', { id, parent, turn: meta?.evalTurn, role, messages: messages.map(message) });
    },
    handleLLMEnd(output, id) {
      const responses = output.generations.flat().map(g =>
        'message' in g && isBaseMessage(g.message) ? message(g.message) : { content: g.text });
      emit('model.end', { id, responses, usage: readLlmResultTokenUsage(output) });
    },
    handleLLMError(error, id) {
      emit('model.error', { id, error: error?.name });
    },
    handleToolStart(tool, input, id, parent, _tags, meta, name, toolCallId) {
      emit('tool.start', { id, parent, turn: meta?.evalTurn, name: name ?? tool.name, input, toolCallId });
    },
    handleToolEnd(output, id) {
      if (isCommand(output)) {
        const messages = (output.update as { messages?: BaseMessage[] } | undefined)?.messages;
        emit('tool.end', { id, output: { type: 'command', messages: messages?.filter(isBaseMessage).map(message) } });
      } else {
        emit('tool.end', { id, output: isBaseMessage(output) ? message(output) : output });
      }
    },
    handleToolError(error, id) {
      emit('tool.error', { id, error: error?.name });
    },
  });
  callback.awaitHandlers = true;
  return callback;
}

// The outer Runnable scopes inherited callbacks to this sample, including both
// Root turns and the summarizer. No process-global handler for concurrent jobs.
export async function traceSample<T>(dir: string, sample: string, execute: () => Promise<T>,
  remote?: BaseCallbackHandler, reusedFrom?: string) {
  const trace = join('traces', sample + '-' + randomUUID() + '.jsonl');
  let fd: number | undefined;
  let seq = 0;
  const close = () => {
    const current = fd;
    fd = undefined;
    if (current !== undefined) closeSync(current);
  };
  const disable = () => {
    console.warn('Local trace unavailable:', sample);
    close();
  };
  const emit: Emit = (event, fields) => {
    if (fd === undefined) return;
    try {
      writeSync(fd, JSON.stringify({ seq: ++seq, time: Date.now(), event, ...fields }) + '\n');
    } catch { disable(); }
  };
  try {
    mkdirSync(join(dir, 'traces'), { recursive: true, mode: 0o700 });
    fd = openSync(join(dir, trace), 'wx', 0o600);
  } catch { disable(); }
  const callbacks = [localCallback(emit)];
  if (remote) callbacks.push(remote);
  emit('sample.start', { sample, reusedFrom });
  try {
    const result = await RunnableLambda.from(async () => execute()).invoke({ sample }, { callbacks, runName: sample });
    emit('sample.end', {});
    return { result, trace: fd === undefined ? undefined : trace };
  } catch (error) {
    emit('sample.error', { error: error instanceof Error ? error.name : 'Error' });
    throw error;
  } finally {
    close();
  }
}
