import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { createCapabilityExecutionMessage } from '@pinpawo/pet-agent/testing';
import test, { type TestContext } from 'node:test';
import { setAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import { buildHostRuntimeConfig } from '../config/runtimeConfig';
import { FileSaver } from '../fileSaver';
import type { ServerDeps } from '../serverTypes';
import { createTestModelServerDeps } from '../testing/modelProfiles';
import { ServerTuiSessionService, readTuiCheckpointMessages } from './serverTuiSessions';
import { createEmptyTuiSessionState, createTuiSession, saveTuiSessionState } from './tuiSessionRegistry';

async function verifyNamespace(t: TestContext, host: 'Chat' | 'TUI') {
  const root = await fs.mkdtemp(join(tmpdir(), 'pinpawo-checkpoint-namespace-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const configured = buildHostRuntimeConfig(root);
  const runtimeConfig = {
    ...configured,
    sessionRoot: root,
    checkpointPath: join(root, basename(configured.checkpointPath)),
    tuiCheckpointPath: join(root, basename(configured.tuiCheckpointPath)),
    tuiSessionPath: join(root, basename(configured.tuiSessionPath)),
  };
  const priorState = createEmptyTuiSessionState();
  const priorSession = createTuiSession(priorState, 'pet-a', 'test-profile');
  const priorRegistryPath = join(root, 'tui-sessions-capability-v6.json');
  saveTuiSessionState(priorState, priorRegistryPath);
  const priorRegistry = await fs.readFile(priorRegistryPath);
  const metadata = { runId: 'run', taskId: 'task' };
  const execution = { planItemId: 'item', delegationId: 'delegation', capability: 'general',
    task: 'Prepare a report.', briefing: 'Prepare the report.' };
  const result = { status: 'returned', delivery: {
    id: 'delivery', task: execution.task, text: 'Prior delivery.',
    scope: { ...metadata, delegationId: execution.delegationId, lane: 'capability:general' },
  } };
  const priorMessages = [
    setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
      id: 'call', name: 'delegate_capability', args: { briefing: execution.briefing },
    }] }), metadata),
    setAgentMessageMetadata(new ToolMessage({ name: 'delegate_capability', tool_call_id: 'call',
      content: JSON.stringify(result), artifact: { kind: 'executed', execution, result },
    }), metadata),
    setAgentMessageMetadata(new AIMessage('Prior reply.'), metadata),
  ];
  assert.throws(() => readTuiCheckpointMessages(priorMessages), /Corrupted delegate_capability record/);

  async function writeMessages(saver: FileSaver, threadId: string, messages: BaseMessage[]) {
    await saver.put({ configurable: { thread_id: threadId } }, {
      v: 4, id: randomUUID(), ts: new Date().toISOString(),
      channel_values: { messages }, channel_versions: { messages: 1 }, versions_seen: {},
    }, { source: 'input', step: 0, parents: {} });
  }
  const priorSaver = new FileSaver(join(root, host === 'TUI' ? 'checkpoints-tui-capability-v6.json' : 'checkpoints-capability-v6.json'));
  await writeMessages(priorSaver, priorSession.threadId, priorMessages);
  const priorTuple = await priorSaver.getTuple({ configurable: { thread_id: priorSession.threadId } });
  const deps = { runtimeConfig, petId: 'pet-a', ...createTestModelServerDeps() } as ServerDeps;
  const options = {
    runtimeConfig, defaultModelProfileId: 'test-profile',
    ...(host === 'Chat' && { checkpointPath: runtimeConfig.checkpointPath }),
    loadContext: async () => ({ pet: { id: 'pet-a', name: 'Paw' } }),
  };
  const service = new ServerTuiSessionService(options);
  assert.deepEqual(await service.listSessions(deps), []);
  const current = service.getActiveSession('pet-a');
  assert.notEqual(current.id, priorSession.id);
  assert.equal(current.messageCount, 0);
  const currentSaver = new FileSaver(host === 'Chat' ? runtimeConfig.checkpointPath : runtimeConfig.tuiCheckpointPath);
  assert.equal(await currentSaver.getTuple({ configurable: { thread_id: priorSession.threadId } }), undefined);
  const item = { id: 'current-item', capability: 'general', objective: 'Prepare a report.' };
  const args = { item, origin: { source: 'plan' }, goal: 'Current request.', briefing: 'Prepare the current report.' };
  await writeMessages(currentSaver, current.threadId, [
    new HumanMessage('Current request.'),
    setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{ id: 'v7-call', name: 'delegate_capability', args }] }), metadata),
    createCapabilityExecutionMessage({ callId: 'v7-call', metadata,
      execution: { workItemId: item.id, delegationId: 'v7-delegation', task: item.objective, capability: item.capability, briefing: args.briefing },
      result: { status: 'returned', delivery: { id: 'v7-delivery', task: item.objective, text: 'Current delivery.',
        scope: { ...metadata, delegationId: 'v7-delegation', lane: 'capability:general' } } } }),
    setAgentMessageMetadata(new AIMessage('Current reply.'), metadata),
  ]);

  const restored = new ServerTuiSessionService(options);
  const beforeList = await fs.readFile(runtimeConfig.tuiSessionPath, 'utf8');
  const listed = await restored.listSessions(deps);
  assert.equal(await fs.readFile(runtimeConfig.tuiSessionPath, 'utf8'), beforeList);
  assert.deepEqual(listed.map(({ id, title, messageCount }) => ({ id, title, messageCount })), [
    { id: current.id, title: 'Current request.', messageCount: 3 },
  ]);
  const { messages } = await restored.readActiveCheckpointPoint(deps);
  assert.deepEqual(messages.map(({ text }) => text), [
    'Current request.', '', 'Current reply.',
  ]);
  assert.deepEqual(messages[1].toolCalls, [{ id: 'v7-call', name: 'delegate_capability', args, status: 'completed' }]);
  assert.deepEqual(messages[2].resultReferences?.map(ref => ref.id), ['v7-delivery']);
  assert.deepEqual(await fs.readFile(priorRegistryPath), priorRegistry);
  assert.deepEqual(await priorSaver.getTuple({ configurable: { thread_id: priorSession.threadId } }), priorTuple);
}

for (const host of ['Chat', 'TUI'] as const) {
  test(`${host} lists and reads v7 sessions without loading or changing v6 records`, t => verifyNamespace(t, host));
}
