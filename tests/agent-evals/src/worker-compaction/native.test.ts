import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { entrypoint, getConfig, MemorySaver } from '@langchain/langgraph';
import { ClearToolUsesEdit, contextEditingMiddleware, summarizationMiddleware } from 'langchain';
import { z } from 'zod';
import { getAgentMessageDelegationScope } from '../../../../packages/pet-agent/src/agent/messages';
import { createSubagent } from '../../../../packages/pet-agent/src/subagent/createSubagent';
import { call, Script } from '../queue-root-fixture';

// Characterize direct installation of LangChain's hooks, independently of the
// four live arms. The trigger uses message count to avoid tokenizer variance.
const scope = { lane: 'capability:inspect' as const, runId: 'run', delegationId: 'worker' };
const receipts = (messages: BaseMessage[]) => messages.filter(ToolMessage.isInstance);

async function replay(mode: 'control' | 'summarize' | 'clear' | 'exclude-public') {
  const root = new HumanMessage({ id: 'root', content: 'Finish inspection.' });
  const dispatch = call('delegate_capability', { item: 'prior' });
  const delivery = new ToolMessage({
    name: 'delegate_capability', tool_call_id: dispatch.tool_calls![0].id!, content: 'public-receipt',
  });
  const modelHistory = [root, dispatch, delivery];
  const briefing = new HumanMessage({ id: 'briefing', content: 'Check the remaining records.' });
  const calls = [call('read'), call('read'), call('read')];
  const replies = [...calls, new AIMessage('Delivered.')];
  replies.forEach((message, i) => {
    const input = 100 * (i + 1);
    message.usage_metadata = { input_tokens: input, output_tokens: 1, total_tokens: input + 1 };
  });
  const worker = new Script(replies);
  const summarizer = new Script([new AIMessage('summary-marker')]);
  const iterations: number[] = [];
  const read = tool((_, { state }: ToolRuntime<{ runModelCallCount: number }>) => {
    iterations.push(state.runModelCallCount);
    return 'report-' + iterations.length;
  }, { name: 'read', description: 'Read a record.', schema: z.object({}) });
  // After two reads, retain the latest complete exchange. keep.messages counts
  // messages for summarization, but tool results for ClearToolUsesEdit.
  const trigger = { messages: modelHistory.length + 1 + 4 };
  const middleware = mode === 'control' ? [] : mode === 'summarize'
    ? [summarizationMiddleware({ model: summarizer, trigger, keep: { messages: 2 } })]
    : [contextEditingMiddleware({ edits: [new ClearToolUsesEdit({
      trigger, keep: { messages: 1 }, excludeTools: mode === 'exclude-public' ? ['delegate_capability'] : [],
    })] })];
  const run = entrypoint({ name: 'native-edits', checkpointer: new MemorySaver() }, async (_start: true) =>
    createSubagent({
      model: worker, tools: [read], messages: [...modelHistory, briefing], promptSections: [], middleware,
      delegation: { scope, modelHistory, briefing }, runnableConfig: getConfig(),
    }));
  const result = await run.invoke(true, { configurable: { thread_id: mode } });
  assert.deepEqual(iterations, [1, 2, 3]);
  assert.equal(result.output, 'Delivered.');
  const view = worker.inputs[2];
  assert.equal(receipts(view).at(-1)?.tool_call_id, calls[1].tool_calls![0].id);
  assert.equal(receipts(view).at(-1)?.text, 'report-2');
  assert.equal(delivery.text, 'public-receipt');
  return { result, view, summarizer };
}

test('native summarization exposes the replacement summary to the Worker even with the reused Root ID', async () => {
  const control = await replay('control');
  const original = receipts(control.result.messages);
  assert.deepEqual(original.map(m => m.text), ['public-receipt', 'report-1', 'report-2', 'report-3']);
  assert.deepEqual(getAgentMessageDelegationScope(original[1]), scope);
  const { result, view, summarizer } = await replay('summarize');
  assert.equal(summarizer.inputs.length, 1);
  assert.ok(summarizer.inputs[0].some(message => message.text.includes('report-1')));
  const summary = result.messages.find(m => m.additional_kwargs.lc_source === 'summarization');
  assert.equal(summary?.id, 'root');
  assert.ok(summary.text.includes('summary-marker'));
  assert.equal(getAgentMessageDelegationScope(summary), null);
  assert.equal(view.find(m => m.id === summary.id)?.text, summary.text);
  assert.deepEqual(receipts(view).map(m => m.text), ['report-2']);
  assert.deepEqual([control.result.initialInputTokens, control.result.tokenUsage?.inputTokens], [100, 1000]);
  assert.deepEqual([result.initialInputTokens, result.tokenUsage?.inputTokens], [200, 900]);
});

test('native context editing rewrites branch receipts and preserves public deliveries only with exclusion', async () => {
  for (const mode of ['clear', 'exclude-public'] as const) {
    const { result, view } = await replay(mode);
    const saved = receipts(result.messages);
    const edited = receipts(view);
    const first = mode === 'exclude-public' ? 'public-receipt' : '[cleared]';
    assert.deepEqual(saved.map(m => m.text), [first, '[cleared]', '[cleared]', 'report-3']);
    assert.deepEqual(edited.map(m => m.tool_call_id), saved.slice(0, 3).map(m => m.tool_call_id));
    assert.deepEqual(edited.map(m => m.text), [first, '[cleared]', 'report-2']);
    // ClearToolUsesEdit replaces the entries in request.messages in place.
    assert.equal(getAgentMessageDelegationScope(saved[1]), null);
    assert.deepEqual(getAgentMessageDelegationScope(saved.at(-1)!), scope);
    assert.deepEqual([result.initialInputTokens, result.tokenUsage?.inputTokens], [100, 1000]);
  }
});
