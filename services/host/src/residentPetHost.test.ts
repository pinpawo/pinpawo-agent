import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AgentServerMessage } from '@pinpawo/agent-session';
import { buildReviewSpec } from '@pinpawo/pet-agent';
import { buildHostRuntimeConfig, createResidentPetHost, FileSaver } from './hostRuntime';
import { createTestModelProfiles } from './testing/modelProfiles';
import { HostToolkitInventoryStore } from './toolkits/toolkitInventory';

test('standalone resident exposes only Session operations and resumes through the interactive peer', async context => {
  const root = await mkdtemp(join(tmpdir(), 'native-resident-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  const review = buildReviewSpec({ id: 'question', view: { kind: 'plain', body: 'Continue?' },
    options: [{ id: 'yes', label: 'Yes', decision: { type: 'approve' } }] });
  const pending = { interruptId: 'current', payload: { kind: 'human_review' as const, reviews: [review] } };
  let waiting = false;
  const turns: string[] = [];
  const host = await createResidentPetHost({
    petId: 'one', petName: 'One', runtimeConfig, modelProfiles: createTestModelProfiles(),
    checkpointer: new FileSaver(runtimeConfig.checkpointPath), sessionStatePath: runtimeConfig.tuiSessionPath,
    capabilities: [], toolkitInventory: new HostToolkitInventoryStore(),
    toolAuthorizationMode: 'require_authorization', autoAuthorizationSafetyLevel: 'strict',
    graphService: { readThreadState: async () => ({ messages: [], currentPlan: null,
      pendingInterrupt: waiting ? pending : null, acceptsResume: waiting }) } as never,
    runAgentTurn: async ({ request, emitEvent }) => {
      turns.push(request.kind);
      waiting = request.kind === 'user_message';
      if (waiting) return { status: 'waiting', pendingInterrupt: pending };
      emitEvent({ type: 'message.completed', role: 'assistant', requestId: request.requestId, messageId: 'reply', text: 'Done' });
      return { status: 'completed', reply: 'Done' };
    },
  });
  context.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  assert.deepEqual(Object.keys(host).sort(), ['close', 'interaction', 'sessions']);
  const messages: AgentServerMessage[] = [];
  const peer = { isConnected: () => true, send: (message: AgentServerMessage) => { messages.push(message); return true; } };
  await host.interaction.connect(peer);
  await host.interaction.handle(peer, { type: 'chat_request', requestId: 'start', message: 'Begin' });
  assert.deepEqual(host.interaction.getQueueSnapshot(), { state: 'waiting' });
  const state = JSON.parse(await readFile(runtimeConfig.tuiSessionPath, 'utf8'));
  assert.equal(Object.hasOwn(state.sessions[state.activeSessionIds.one], 'continuation'), false);
  const answer = { type: 'interrupt.resume' as const, requestId: 'answer', interruptId: 'current',
    value: { decisions: [{ interactionId: 'question', selectedOptionId: 'yes' }] } };
  await host.interaction.handle(peer, { ...answer, interruptId: 'stale', requestId: 'old' });
  assert.deepEqual(turns, ['user_message']);
  assert.equal(await host.interaction.handle(peer, answer), undefined);
  assert.deepEqual(turns, ['user_message', 'resume']);
  assert.deepEqual(messages.flatMap(message => message.type === 'event' && message.event.requestId === 'answer'
    ? [message.event.type] : []), ['run.started', 'message.completed']);
  assert.deepEqual(host.interaction.getQueueSnapshot(), { state: 'open' });
});
