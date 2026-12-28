import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { ChatGenerationChunk } from '@langchain/core/outputs';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { buildReviewSpec, compileAgentRegistry, defineInstructionDocument, mainConversationMessages, type AgentModels } from '@pinpawo/pet-agent';
import { withScriptedDelegation } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { FileSaver } from '../fileSaver';
import { HostGraphService } from './agentGraphService';
import { consumeRootStream } from '../events/rootStreamEventAdapter';
import type { AgentChannelSetup } from './agentChannel';

for (const decision of ['approve', 'respond', 'reject', 'stop'] as const) {
  test(`Host graph.stream preserves a reviewed multi-chunk action and restores ${decision} via FileSaver (#1029)`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'pinpawo-host-stream-review-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, 'checkpoints.json');
    let calls = 0;
    let toolRuns = 0;
    let supervisorCalls = 0;
    let policyCalls = 0;
    const policyModel = { withStructuredOutput: () => ({ invoke: async () => {
      policyCalls++;
      return { riskScore: 10, reason: 'Requires human authorization.' };
    } }) } as unknown as AgentModels['act'];
    const inputs: BaseMessage[][] = [];
    class Model extends BaseChatModel {
      _llmType() { return 'multi-chunk-review-fixture'; }
      bindTools() { return this; }
      async _generate(): Promise<never> { throw new Error('expected model streaming'); }
      async *_streamResponseChunks(messages: BaseMessage[]) {
        inputs.push(messages);
        calls++;
        if (calls > 1) {
          yield new ChatGenerationChunk({ text: 'done', message: new AIMessageChunk({ id: 'final', content: 'Verified evidence 74902.' }) });
          return;
        }
        const chunks = [
          new AIMessageChunk({ id: 'action', content: [{ type: 'reasoning', reasoning: 'PRIVATE-', index: 0 }] }),
          new AIMessageChunk({ id: 'action', content: [{ type: 'reasoning', reasoning: 'THOUGHT', index: 0 }] }),
          new AIMessageChunk({ id: 'action', content: [{ type: 'text', text: 'Visible ', index: 1 }] }),
          new AIMessageChunk({ id: 'action', content: [{ type: 'text', text: 'text.', index: 1 }], tool_call_chunks: [{ id: 'call-1', name: 'reviewed_action', args: '{"value":"', index: 2 }] }),
          new AIMessageChunk({ id: 'action', content: '', tool_call_chunks: [{ args: 'original"}', index: 2 }] }),
        ];
        for (const message of chunks) yield new ChatGenerationChunk({ text: '', message });
      }
    }
    const model = new Model({});
    const rawTool = tool(async () => { toolRuns++; return 'executed'; }, {
      name: 'reviewed_action', description: 'A reviewed action', schema: z.object({ value: z.string() }),
    });
    const registry = compileAgentRegistry({
      capabilities: [{ name: 'general', description: 'General work.', uses: ['local'], instructions: defineInstructionDocument({ content: 'Execute the task.' }) }],
      toolkits: [{ name: 'local', description: 'Local.', tools: [{ tool: rawTool, review: {
        request: () => buildReviewSpec({ view: { kind: 'plain', body: 'Approve?' }, options: [
          { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
          { id: 'reject', label: 'Reject', decision: { type: 'reject', message: 'Do not execute.' } },
          { id: 'respond', label: 'Respond', input: { kind: 'text', key: 'message' }, decision: { type: 'respond', messageInputKey: 'message' } },
        ] }),
      } }] }],
    });
    let nextEntryMessages: BaseMessage[] = [];
    const entry = { bindTools: () => ({ invoke: async (messages: BaseMessage[]) => {
      if (messages.some(message => HumanMessage.isInstance(message) && message.text === 'What was the evidence?')) {
        nextEntryMessages = messages;
        return new AIMessage('Verified evidence 74902.');
      }
      return new AIMessage({ content: '', tool_calls: [{ id: 'entry', name: 'plan_request', args: { goal: 'Inspect.' } }] });
    } }) } as unknown as AgentModels['act'];
    const makeSetup = () => ({
      registry,
      graphConfig: {
        models: { act: entry, answer: entry, decision: policyModel, subagent: model }, checkpoint: new FileSaver(path),
        runSupervisorRunner: withScriptedDelegation({ invoke: async () => {
          supervisorCalls++;
          if (supervisorCalls === 1) return { name: 'update_plan', delegate: 0, args: { add: [{ capability: 'general', objective: 'Inspect.' }] } };
          return { reply: 'Done.' };
        } }),
      },
      input: { threadId: `host-stream-${decision}`, messages: [new HumanMessage('Inspect.')], globalReviewPolicy: { mode: 'auto_authorization' } },
      interfaceContext: { kind: 'tui', threadId: `host-stream-${decision}`, capabilities: { humanReview: true, sessionAuthorization: false } },
    } as AgentChannelSetup);
    const observed: Array<{ type: string; text?: string }> = [];
    const operations: string[] = [];
    const livePlanStatuses: string[] = [];
    const consume = async (service: HostGraphService, setup: AgentChannelSetup, resume?: { interruptId: string; value: unknown }) => {
      const stream = await service.stream(setup, resume);
      await consumeRootStream(stream, {
        requestId: 'req', isCurrent: () => true,
        emitEvent: (event) => {
          if (event.type === 'message.delta' || event.type === 'subagent.message.completed') observed.push(event);
        },
        onPlan: (plan) => {
          for (const step of plan?.items ?? []) livePlanStatuses.push(step.status);
        },
        projectToolEvent: (event) => { operations.push(`${event.event}:${event.name}`); },
      }, { messages: [], visibleReply: null, interrupts: null });
    };
    await consume(new HostGraphService(), makeSetup());
    const restartedService = new HostGraphService();
    const restartedSetup = makeSetup();
    const pending = (await restartedService.readThreadState(restartedSetup)).pendingInterrupt;
    assert.ok(pending);
    assert.ok(livePlanStatuses.includes('active'), 'the live plan marks the delegated item active before approval');
    const reviewId = pending.payload.reviews[0]?.id;
    assert.ok(reviewId);
    assert.equal(calls, 1);
    assert.equal(policyCalls, 1);
    assert.equal(toolRuns, 0);
    if (decision === 'stop') {
      await restartedService.endRun(restartedSetup);
    } else {
      await consume(restartedService, restartedSetup, { interruptId: pending.interruptId,
        value: { decisions: [{
          reviewId, selectedOptionId: decision, ...(decision === 'respond' ? { input: { message: 'Use read-only.' } } : {}),
        }] },
      });
    }
    assert.equal((await restartedService.readThreadState(restartedSetup)).pendingInterrupt, null);
    assert.equal(policyCalls, 1, 'resume must restore the persisted auto-review model result');
    assert.equal(toolRuns, decision === 'approve' ? 1 : 0);
    assert.deepEqual(operations.filter(event => event.endsWith(':reviewed_action')),
      decision === 'approve' ? ['on_tool_start:reviewed_action', 'on_tool_end:reviewed_action'] : []);
    assert.equal(calls, decision === 'stop' ? 1 : 2);
    assert.equal(supervisorCalls, decision === 'stop' ? 1 : 2);
    if (decision === 'respond' || decision === 'reject') {
      const next = inputs.at(-1)!;
      const action = next.find((item) => AIMessage.isInstance(item) && item.id === 'action');
      assert.ok(AIMessage.isInstance(action));
      assert.equal(AIMessageChunk.isInstance(action), false);
      assert.equal('tool_call_chunks' in action, false);
      assert.ok(Array.isArray(action.content));
      const blocks = action.content as Array<Record<string, unknown>>;
      assert.deepEqual(blocks.filter(block => block.type !== 'tool_call').map(block => block.type), ['reasoning', 'text']);
      assert.equal(blocks[0].reasoning, 'PRIVATE-THOUGHT');
      assert.equal(blocks[1].text, 'Visible text.');
      assert.deepEqual(action.tool_calls?.map(({ id, name, args }) => ({ id, name, args })), [{ id: 'call-1', name: 'reviewed_action', args: { value: 'original' } }]);
      const result = next.find((item) => ToolMessage.isInstance(item) && item.tool_call_id === 'call-1');
      assert.ok(result, 'the rejected action must have a matching tool result');
      assert.equal(JSON.parse(result.text).reason, decision === 'respond' ? 'Use read-only.' : 'Do not execute.');
    }
    assert.equal(observed.filter(item => item.type === 'subagent.message.completed' && item.text === 'Visible text.').length, 1);
    if (decision === 'respond' || decision === 'reject') {
      const freshHost = new HostGraphService();
      const original = makeSetup();
      const followup = { ...original, input: { ...original.input, messages: [new HumanMessage('What was the evidence?')] } };
      const isDelivery = (message: BaseMessage) => ToolMessage.isInstance(message) && message.name === 'delegate_capability'
        && message.text.includes('Verified evidence 74902.');
      assert.equal(mainConversationMessages((await freshHost.readThreadState(followup)).messages).filter(isDelivery).length, 1);
      await consume(freshHost, followup);
      assert.ok(nextEntryMessages.some(message => message.text.includes('Verified evidence 74902.')),
        'Entry can see the result of the previous execution');
      assert.ok(!nextEntryMessages.some(isDelivery), 'Entry does not receive a native delegation receipt');
    }
    assert.ok(observed.every((item) => !item.text?.includes('PRIVATE-') && !item.text?.includes('THOUGHT')));
  });
}
