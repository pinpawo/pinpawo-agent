import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { EVIDENCE_LANE, GOAL_LANE, getAgentMessageLane } from '../../../packages/pet-agent/src/agent/messages';
import { planWorkForFixture } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { defineInstructionDocument, type AgentInvocationHint } from '@pinpawo/pet-agent';
import { createChannelPlugin } from '@pinpawo-plugin/channel';
import { buildHostRuntimeConfig, FileSaver } from 'pinpawo/host-runtime';
import { createStudioPetHost } from '../../../packages/studio/src/dispatch/studioPetHost';
import { HostGraphService } from '../../../services/host/src/agent/agentGraphService';
import type { AgentChannelSetup } from '../../../services/host/src/agent/agentChannel';
import { createTestModelProfiles } from '../../../services/host/src/testing/modelProfiles';
import { buildHostToolkitInventory, HostToolkitInventoryStore } from '../../../services/host/src/toolkits/toolkitInventory';
import { createChannelWithPets, createStudioWithPets } from '../../support/livePets';
import { createInvocationContextBridge } from './invocationContextBridge';

class Model extends BaseChatModel {
  private index = 0;
  constructor(private readonly respond: (messages: BaseMessage[], index: number) => AIMessage) { super({}); }
  _llmType() { return 'channel-preparation-test'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    const message = this.respond(messages, this.index++);
    return { generations: [{ message, text: message.text }] };
  }
}

const call = (name: string, args: Record<string, unknown>, id: string) =>
  new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });

test('a separate Channel hint reaches planning and Channel context is read before business work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'channel-hint-'));
  const goal = randomUUID(), original = randomUUID(), evidence = randomUUID(), final = randomUUID();
  const bridge = createInvocationContextBridge();
  const channel = createChannelPlugin({ httpRoute: false });
  let host: Awaited<ReturnType<typeof createStudioPetHost>> | undefined;
  let studio: Awaited<ReturnType<typeof createStudioWithPets>> | undefined;
  let observedHint: AgentInvocationHint | undefined;
  let read = false, business = false, settled = false;
  const entry = new Model(messages => {
    assert.ok(observedHint);
    assert.ok(messages.some(m => m.text.startsWith('<invocation_hint ')));
    assert.ok(messages.every(m => !m.text.includes(observedHint!.instruction)),
      'the provider’s execution instruction is not sent to Entry');
    return call('plan_request', { goal }, 'request');
  });
  const supervisor = new Model((messages, index) => {
    assert.ok(messages.some(m => m.text.includes(original)), 'Supervisor receives the Channel message');
    assert.ok(messages.some(m => m.text.includes(observedHint!.instruction)), 'Supervisor receives the provider hint');
    const goals = messages.filter(m => getAgentMessageLane(m) === GOAL_LANE);
    assert.equal(goals.length, 1);
    assert.ok(goals[0].text.includes(goal));
    const readItem = { capability: 'channel_context', objective: 'Read current conversation background.' };
    const reviewItem = { capability: 'review', objective: 'Review the requested evidence.' };
    if (index === 0) return call('update_plan', { add: [readItem, reviewItem] }, 'plan');
    if (index === 1) return call('delegate_capability', planWorkForFixture(messages, readItem, 'Read the latest relevant Channel background.'), 'read');
    if (index === 2) {
      assert.equal(read, true);
      return call('update_plan', { complete: [planWorkForFixture(messages, readItem).item] }, 'accept-context');
    }
    if (index === 3) {
      assert.ok(messages.some(m => AIMessage.isInstance(m) && getAgentMessageLane(m) === EVIDENCE_LANE && m.text === evidence));
      return call('delegate_capability', planWorkForFixture(messages, reviewItem, 'Use the returned background to review the evidence.'), 'review');
    }
    if (index === 4) {
      assert.equal(business, true);
      return call('update_plan', { complete: [planWorkForFixture(messages, reviewItem).item] }, 'accept-review');
    }
    assert.equal(index, 5);
    return new AIMessage(`[@Local](participant:human:local) ${final}`);
  });
  const child = new Model((messages, index) => {
    if (index === 0) return call('channel_read_context', {}, 'read-channel');
    if (index === 1) {
      const result = messages.find(m => ToolMessage.isInstance(m) && m.name === 'channel_read_context');
      assert.ok(result);
      const context = JSON.parse(result.text);
      assert.ok(context.messages.some((m: { body: string }) => m.body === original));
      read = true;
      return new AIMessage(evidence);
    }
    assert.equal(index, 2);
    assert.equal(read, true);
    assert.ok(messages.some(m => ToolMessage.isInstance(m) && m.name === 'delegate_capability' && m.text.includes(evidence)),
      'the next Capability receives the context delivery through canonical history');
    business = true;
    return new AIMessage('The requested evidence is aligned.');
  });
  try {
    const inventory = await buildHostToolkitInventory({ sources: [{ id: 'channel', kind: 'plugin', definitions: channel.toolkits }] });
    const config = buildHostRuntimeConfig(root), graph = new HostGraphService();
    const setupModels = (setup: AgentChannelSetup): AgentChannelSetup => {
      observedHint = setup.input.context?.hint;
      return { ...setup, graphConfig: { ...setup.graphConfig, models: { answer: entry, act: supervisor, subagent: child } } };
    };
    host = await createStudioPetHost({ petId: 'reviewer', petName: 'Reviewer', runtimeConfig: config,
      modelProfiles: createTestModelProfiles(), resolveInvocationContext: bridge.resolveInvocationContext,
      capabilities: [
        { name: 'channel_context', description: 'Read and summarize current Channel background.', uses: ['channel'], instructions: defineInstructionDocument({ content: 'Read relevant Channel messages and return their background.' }) },
        { name: 'review', description: 'Review evidence against the background.', uses: [], instructions: defineInstructionDocument({ content: 'Review the requested evidence using the available background.' }) },
      ],
      toolkitInventory: new HostToolkitInventoryStore(inventory), toolAuthorizationMode: 'full_access', autoAuthorizationSafetyLevel: 'strict',
      checkpointer: new FileSaver(config.checkpointPath), sessionStatePath: config.tuiSessionPath,
      graphService: { readThreadState: (setup: AgentChannelSetup) => graph.readThreadState(setupModels(setup)),
        settleAbortedRun: (setup: AgentChannelSetup) => graph.settleAbortedRun(setupModels(setup)),
        stream: (setup: AgentChannelSetup) => graph.stream(setupModels(setup)) } as never,
    });
    host.resident.dispatch.onDispatchLifecycle(event => { if (event.state === 'completed') settled = true; });
    studio = await createStudioWithPets({ studioId: 'separate-hint', plugins: [channel], onPreparedContextResolver: bridge.onPreparedContextResolver,
      storage: { kind: 'sqlite', path: join(root, 'studio.sqlite') },
      pets: [{ registration: { petId: 'reviewer', name: 'Reviewer' }, dispatch: host.resident.dispatch, sessions: host.sessions }],
    });
    const me = { kind: 'human' as const, id: 'local' };
    const cid = (await createChannelWithPets(studio!, channel.service, me, { title: 'Preparation', pets: ['reviewer'] })).channel.channelId;
    await channel.sendMessage(cid, { body: original }, me);
    await channel.run(cid, 'reviewer', original, { kind: 'trigger', id: 'test' });
    for (let i = 0; i < 1000 && !settled; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(settled, true);
    assert.equal(read, true); assert.equal(business, true);
    assert.equal((await channel.service.readContext(me, cid)).messages.filter(m => m.author.kind === 'pet').length, 1);
  } finally {
    await studio?.shutdown();
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
});
