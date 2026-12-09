import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { MemorySaver, isCommand } from '@langchain/langgraph';
import { buildOrchestratorRunInput, compileAgentRegistry, createOrchestratorGraph, defineInstructionDocument } from '@pinpawo/pet-agent';
import { readCapabilityExecutions } from '../../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createFilesToolkit } from './index';
import { viewFileChunkTool } from './fileTools';
import { citeSourceTool } from './sourceReferences';

const body = '# Release\nNew search filter.\nNot part of the citation.\n';
const source = { path: 'RELEASE.md', startLine: 2, endLine: 2, sha256: createHash('sha256').update(body).digest('hex') };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-citations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'RELEASE.md'), body);
  return root;
}

function config(workdir: string, callId: string, messages: BaseMessage[] = []) {
  return { context: { executionScope: { threadId: 'thread', taskId: 'task', runId: 'run', delegationId: 'attempt', workdir } },
    toolCall: { id: callId, name: callId, args: {} }, toolCallId: callId, state: { messages } };
}

test('records actual displayed range, not requested lines past EOF or unread ranges', async t => {
  const root = await fixture(t);
  const read = await viewFileChunkTool.invoke({ path: join(root, 'RELEASE.md'), startLine: 2, endLine: 900 },
    config(root, 'read') as never);
  assert.ok(ToolMessage.isInstance(read));
  assert.deepEqual(read.artifact, { ...source, endLine: 4 });
  const selected: unknown = await citeSourceTool.invoke({ path: 'RELEASE.md', startLine: 2, endLine: 2 }, config(root, 'cite', [read]) as never);
  assert.ok(isCommand(selected));
  const state = selected.update as Record<string, unknown>;
  const result = createFilesToolkit().getResult!;
  assert.deepEqual(result(state, { delegationId: 'attempt' }).sourceRefs, [source]);
  assert.deepEqual(result(state, { delegationId: 'new-attempt' }).sourceRefs, []);
  for (const args of [{ ...source, startLine: 1 }, { ...source, endLine: 5 }, { ...source, path: '../RELEASE.md' }]) {
    const { sha256: _, ...range } = args;
    assert.equal(isCommand(await citeSourceTool.invoke(range, config(root, 'cite', [read]) as never)), false);
  }
});

test('does not emit a source reference for a truncated line or a symlink outside workdir', async t => {
  const root = await fixture(t);
  const other = await fixture(t);
  await symlink(join(other, 'RELEASE.md'), join(root, 'outside.md'));
  await writeFile(join(root, 'oversized.md'), 'a'.repeat(200_000));
  for (const name of ['outside.md', 'oversized.md']) {
    const output = await viewFileChunkTool.invoke({ path: join(root, name) }, config(root, 'read') as never);
    assert.equal(ToolMessage.isInstance(output) ? output.artifact : undefined, undefined);
  }
});

function call(name: string, args: Record<string, unknown>, id: string) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
}
type Turn = AIMessage | ((messages: BaseMessage[]) => AIMessage);
class Script extends BaseChatModel {
  constructor(readonly turns: Turn[]) { super({}); }
  _llmType() { return 'file-source-reference-test'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    const next = this.turns.shift();
    assert.ok(next);
    const message = typeof next === 'function' ? next(messages) : next;
    return { generations: [{ message, text: message.text }] };
  }
}

test('real delegated file read hands only selected source lines out in its public result', async t => {
  const root = await fixture(t);
  const objective = 'Report what RELEASE.md says is ready.';
  const worker = new Script([
    call('view_file_chunk', { path: 'RELEASE.md', startLine: 1, endLine: 3 }, 'read'),
    call('cite_source', { path: 'RELEASE.md', startLine: 2, endLine: 2 }, 'cite'),
    new AIMessage('The new search filter is ready.'),
  ]);
  const supervisor = new Script([
    call('submit_work', { source: 'plan', tasks: [{ capability: 'general', objective }] }, 'submit'),
    call('delegate_capability', {}, 'delegate'),
    messages => {
      const result = messages.find(m => ToolMessage.isInstance(m) && m.name === 'delegate_capability');
      assert.ok(result, 'Supervisor receives the native result');
      assert.deepEqual(JSON.parse(result.text).sourceRefs, [source]);
      assert.doesNotMatch(result.text, /Not part of the citation/);
      return call('review_current', { completed: true, reason: 'Returned the readiness summary.' }, 'accept');
    },
    new AIMessage('The new search filter is ready.'),
  ]);
  const registry = compileAgentRegistry({ toolkits: [createFilesToolkit()], capabilities: [{
    name: 'general', description: 'Inspect files.', uses: ['files'],
    instructions: defineInstructionDocument({ content: 'Read relevant workspace files.' }),
  }] });
  const answer = new Script([call('plan_request', { goal: objective }, 'route')]);
  const graph = createOrchestratorGraph({ models: { answer, act: supervisor, subagent: worker }, checkpoint: new MemorySaver() });
  const state = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(objective)]), {
    configurable: { thread_id: 'read-and-cite', registry }, context: { workdir: root },
  });
  const [execution] = readCapabilityExecutions(state.messages);
  assert.ok(execution);
  assert.deepEqual(execution.result.sourceRefs, [source]);
  assert.equal(execution.result.deliverables, undefined);
  assert.ok(!state.messages.some(m => m.text.includes('Not part of the citation')));
});
