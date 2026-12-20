import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { planWorkForFixture } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { defineInstructionDocument } from '@pinpawo/pet-agent';
import { createChannelPlugin } from '@pinpawo-plugin/channel';
import { channelDispatchInput } from '../../support/channelDispatchInput';
import { buildHostRuntimeConfig, FileSaver } from 'pinpawo/host-runtime';
import { createStudioPetHost } from '../../../packages/studio/src/dispatch/studioPetHost';
import { HostGraphService } from '../../../services/host/src/agent/agentGraphService';
import type { AgentChannelSetup } from '../../../services/host/src/agent/agentChannel';
import { createTestModelProfiles } from '../../../services/host/src/testing/modelProfiles';
import { buildHostToolkitInventory, HostToolkitInventoryStore } from '../../../services/host/src/toolkits/toolkitInventory';
import { createChannelWithPets, createStudioWithPets } from '../../support/livePets';
import { readChannelTestInput } from '../../support/channelDispatchInput';
import { createInvocationContextBridge } from './invocationContextBridge';

class ScriptedModel extends BaseChatModel {
  private calls = 0;
  constructor(private readonly respond: (messages: BaseMessage[], index: number) => AIMessage | Promise<AIMessage>) { super({}); }
  _llmType() { return 'channel-incoming-input-test'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    const message = await this.respond(messages, this.calls++);
    return { generations: [{ message, text: message.text }] };
  }
}

const call = (name: string, args: Record<string, unknown>, id: string) =>
  new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });

async function waitFor(done: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 1000; i++) {
    if (await done()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Incoming Channel input did not settle.');
}

for (const delivery of ['boundary', 'interrupt'] as const) {
  test(`Channel input ${delivery === 'boundary' ? 'queues behind the original subject' : 'continues the interrupted plan'} without duplicate public delivery`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'channel-incoming-'));
    const announcement = randomUUID(), update = randomUUID(), final = randomUUID(), originalFinal = randomUUID();
    const me = { kind: 'human' as const, id: 'local' };
    const channel = createChannelPlugin({ httpRoute: false });
    const bridge = createInvocationContextBridge();
    const lifecycle: Array<{ state: string; dispatchId: string }> = [];
    let host: Awaited<ReturnType<typeof createStudioPetHost>> | undefined;
    let studio: Awaited<ReturnType<typeof createStudioWithPets>> | undefined;
    let started = false, aborted = false, toolCalls = 0, entryCalls = 0;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const probe = tool(async (_input, config) => {
      toolCalls++;
      started = true;
      await new Promise<void>((resolve, reject) => {
        const abort = () => { aborted = true; reject(config.signal?.reason ?? new Error('Aborted')); };
        config.signal?.addEventListener('abort', abort, { once: true });
        if (config.signal?.aborted) abort();
        void held.then(resolve).finally(() => config.signal?.removeEventListener('abort', abort));
      });
      return 'A factual completed delivery.';
    }, { name: 'probe', description: 'Perform the controlled work.', schema: z.object({}) });
    try {
      const inventory = await buildHostToolkitInventory({ sources: [
        { id: 'channel', kind: 'plugin', definitions: channel.toolkits },
        { id: 'probe', kind: 'plugin', definitions: [{ name: 'probe', description: 'Controlled work.', tools: [{ tool: probe }] }] },
      ] });
      const entry = new ScriptedModel(messages => {
        entryCalls++;
        const current = [...messages].reverse().find(message => message._getType() === 'human')!;
        const input = readChannelTestInput(current.text);
        assert.equal(messages[0]!._getType(), 'system');
        assert.equal(messages[0]!.text.split(announcement).length - 1, 1);
        assert.ok(messages.slice(1).every(message => !message.text.includes(announcement)));
        if (entryCalls === 1) {
          return call('plan_request', { goal: 'Perform controlled work and reconcile delivery.' }, 'initial-plan');
        }
        assert.equal(entryCalls, 2, 'the additional input executes once');
        assert.equal(input.author.kind, 'pet', 'continuation preserves the actual source');
        assert.equal(input.author.participantId, 'pet:reviewer');
        assert.equal(input.body, update);
        return delivery === 'boundary' ? new AIMessage(final) : call('continue', {}, 'continue-input');
      });
      const supervisor = new ScriptedModel((messages, index) => {
        const item = { capability: 'inspect', objective: 'Perform controlled work.' };
        if (index === 0) return call('update_plan', { add: [item] }, 'plan');
        if (index === 1) return call('delegate_capability', planWorkForFixture(messages, item, 'Perform controlled work.'), 'delegate');
        assert.equal(messages.some(message => message._getType() === 'human' && message.text.includes(update)), delivery === 'interrupt',
          'normal queued input must not replace the active Supervisor subject');
        const result = [...messages].reverse().find(message => ToolMessage.isInstance(message) && message.name === 'delegate_capability');
        if (delivery === 'boundary') {
          assert.ok(result, 'the completed delivery survives checkpoint and continuation');
          if (index === 2) return call('update_plan', { complete: [planWorkForFixture(messages, item).item] }, 'accept');
          assert.equal(index, 3);
        } else {
          assert.ok(!result, 'cancelled work is not represented as a returned delivery');
          assert.equal(index, 2);
        }
        return new AIMessage(delivery === 'boundary' ? originalFinal : final);
      });
      const child = new ScriptedModel((_messages, index) => index === 0
        ? call('probe', {}, 'probe-call') : new AIMessage('A factual completed delivery.'));
      const config = buildHostRuntimeConfig(root);
      const graph = new HostGraphService();
      const modelSetup = (setup: AgentChannelSetup): AgentChannelSetup => ({ ...setup,
        graphConfig: { ...setup.graphConfig, models: { act: supervisor, answer: entry, subagent: child } },
      });
      host = await createStudioPetHost({ petId: 'worker', petName: 'Worker', runtimeConfig: config,
        resolveInvocationContext: bridge.resolveInvocationContext, modelProfiles: createTestModelProfiles(),
        capabilities: [{ name: 'inspect', description: 'Perform controlled work.', uses: ['probe', 'channel'],
          instructions: defineInstructionDocument({ content: 'Perform the requested controlled work.' }) }],
        toolAuthorizationMode: 'full_access', autoAuthorizationSafetyLevel: 'strict',
        toolkitInventory: new HostToolkitInventoryStore(inventory), checkpointer: new FileSaver(config.checkpointPath),
        sessionStatePath: config.tuiSessionPath,
        graphService: {
          readThreadState: (setup: AgentChannelSetup) => graph.readThreadState(modelSetup(setup)),
          endRun: (setup: AgentChannelSetup) => graph.endRun(modelSetup(setup)),
          settleAbortedRun: (setup: AgentChannelSetup) => graph.settleAbortedRun(modelSetup(setup)),
          stream: (setup: AgentChannelSetup) => graph.stream(modelSetup(setup)),
        } as never,
      });
      host.resident.dispatch.onDispatchLifecycle(event => lifecycle.push({ state: event.state, dispatchId: event.dispatchId }));
      studio = await createStudioWithPets({ studioId: 'incoming', plugins: [channel],
        onPreparedContextResolver: bridge.onPreparedContextResolver,
        storage: { kind: 'sqlite', path: join(root, 'studio.sqlite') },
        pets: [{ registration: { petId: 'worker', name: 'Worker' }, dispatch: host.resident.dispatch, sessions: host.sessions },
          { registration: { petId: 'reviewer', name: 'Reviewer' }, dispatch: {
            readExecution: () => ({ queued: [], recent: [] }),
            getQueueSnapshot: () => ({ state: 'open', activeOperation: null, queuedConversations: 0, queuedDispatches: 0 }),
            onQueueChange: () => () => {}, onDispatchLifecycle: () => () => {}, dispatch: async () => {},
          } }],
      });
      const cid = (await createChannelWithPets(studio!, channel.service, me, { title: 'Incoming input', prompt: announcement,
        pets: ['worker', 'reviewer'] }, { studio: true })).channel.channelId;
      const initial = (await channel.sendMessage(cid, { body: 'Start the controlled work.' }, me)).message;
      const workerBinding = await channel.service.reserveSession(cid, 'worker', () => 'worker:11111111');
      await studio.dispatch({ petId: 'worker', request: channelDispatchInput(initial),
        session: { id: workerBinding.sessionId, create: true }, scope: { namespace: 'channel', id: cid } });
      await channel.service.confirmSession(workerBinding);
      await waitFor(() => started);
      if (delivery === 'boundary') {
        const reviewer = await channel.run(cid, 'reviewer', 'Return the controlled review.', { kind: 'trigger', id: 'test-review' });
        studio.notify({ source: 'resident-pet', type: 'dispatch.message', occurredAt: new Date().toISOString(),
          payload: { petId: 'reviewer', invocationId: reviewer.invocationId, sessionId: reviewer.sessionId,
            scope: { namespace: 'channel', id: cid },
            message: { type: 'message.completed', messageId: 'review-result', role: 'assistant', text: update } },
        });
        await waitFor(async () => (await channel.service.readContext(me, cid)).messages.some(message => message.body === update));
        const message = (await channel.service.readContext(me, cid)).messages.find(message => message.body === update)!;
        await studio.dispatch({ petId: 'worker', request: channelDispatchInput(message),
          session: { id: workerBinding.sessionId }, scope: { namespace: 'channel', id: cid } });
        await waitFor(() => host!.resident.dispatch.getQueueSnapshot().queuedDispatches === 1);
        assert.equal(aborted, false, 'ordinary input waits for the delegation');
        assert.equal(entryCalls, 1);
        release();
      } else {
        const message = (await channel.service.postMessage({ kind: 'pet', id: 'reviewer' }, cid, { body: update })).message;
        const binding = await channel.service.getSession(cid, 'worker');
        assert.ok(binding);
        await studio.dispatch({ petId: 'worker', request: channelDispatchInput(message),
          session: { id: binding.sessionId }, scope: { namespace: 'channel', id: cid }, delivery: 'interrupt' });
      }
      await waitFor(async () => (await channel.service.readContext(me, cid)).messages.some(message => message.body === final));
      await waitFor(() => host!.resident.dispatch.getQueueSnapshot().state === 'open');
      const messages = (await channel.service.readContext(me, cid)).messages;
      assert.deepEqual(messages.filter(message => message.author.id === 'worker').map(message => message.body), delivery === 'boundary' ? [originalFinal, final] : [final]);
      assert.equal(toolCalls, 1, 'continuing does not replay the earlier tool');
      assert.equal(aborted, delivery === 'interrupt');
      assert.equal(lifecycle.filter(event => event.state === 'running').length, 2);
      assert.equal(lifecycle.filter(event => event.state === 'interrupted').length, delivery === 'interrupt' ? 1 : 0);
      assert.equal(lifecycle.filter(event => event.state === 'completed').length, delivery === 'interrupt' ? 1 : 2);
      assert.equal(lifecycle.filter(event => event.state === 'message').length, delivery === 'boundary' ? 2 : 1, 'each completed subject publishes once');
    } finally {
      release();
      await host?.close();
      await studio?.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });
}
