import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import {
  Annotation, Command, END, MessagesAnnotation, Overwrite, START, StateGraph, getConfig, interrupt, task,
} from '@langchain/langgraph';
import { FileSaver } from './fileSaver';

test('FileSaver retains A and both Worker branches across approval, reload and GC', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pinpawo-worker-fork-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'checkpoints.json');
  const config = { configurable: { thread_id: 'fork' } };
  async function reopen() {
    const saver = new FileSaver(path);
    saver.acquireHostWriterLease('test-host');
    try {
      await saver.runHostStartupMaintenance();
      await saver.collectThreadGarbage(config.configurable.thread_id);
    } finally {
      saver.releaseHostWriterLease();
    }
    return saver;
  }

  const State = Annotation.Root({ step: Annotation<string>() });
  const finished: string[] = [];
  const heads = new Map<string, string>();
  const build = (checkpointer: FileSaver) => new StateGraph(State)
    .addNode('capability', ({ step }) => task('worker-000000000000000000000001', async () => {
      const current = getConfig();
      const at = (id: string) => ({ ...current, configurable: { ...current.configurable, checkpoint_id: id } });
      const child = new StateGraph(MessagesAnnotation)
        .addNode('work', () => {
          if (step === 'B') assert.equal(interrupt('Approve B?'), 'yes');
          finished.push(step);
          if (step === 'A') return { messages: [
            new AIMessage({ id: 'action-a', content: 'Read A', tool_calls: [{ name: 'read', args: {}, id: 'call-a' }] }),
            new ToolMessage({ id: 'receipt-a', name: 'read', tool_call_id: 'call-a', content: 'original A' }),
          ] };
          return { messages: [new AIMessage({ id: step, content: step })] };
        }).addEdge(START, 'work').addEdge('work', END).compile({ checkpointer: true });

      if (step === 'A') {
        await child.invoke({ messages: [new HumanMessage('Briefing A')] }, current);
      } else if ((await child.getState(current)).next.length) {
        await child.invoke(null, current);
      } else {
        // B and C both fork from A, even though B is current when C starts.
        const source = at(heads.get('A')!);
        assert.equal((await child.getState(source)).values.messages?.at(-1)?.id, 'receipt-a');
        const fork = await child.updateState(source, { messages: new Overwrite([new HumanMessage('Summary A')]) }, START);
        await child.invoke(null, at(fork.configurable?.checkpoint_id));
      }
      heads.set(step, (await child.getState(current)).config.configurable?.checkpoint_id);
      return { step };
    })())
    .addEdge(START, 'capability').addEdge('capability', END).compile({ checkpointer });

  await build(new FileSaver(path)).invoke({ step: 'A' }, config);
  await build(await reopen()).invoke({ step: 'B' }, config);
  assert.deepEqual(finished, ['A']);
  const resumed = build(await reopen());
  const pending = (await resumed.getState(config)).tasks.flatMap(task => task.interrupts);
  assert.deepEqual(pending.map(item => item.value), ['Approve B?']);
  const id = pending[0].id;
  assert.ok(id);
  await resumed.invoke(new Command({ resume: { [id]: 'yes' } }), config);
  await build(await reopen()).invoke({ step: 'C' }, config);
  assert.deepEqual(finished, ['A', 'B', 'C']);

  const saver = await reopen();
  const snapshots = [];
  for await (const tuple of saver.list(config)) snapshots.push(tuple);
  assert.equal(snapshots.filter(tuple => !tuple.config.configurable?.checkpoint_ns).length, 1);
  const worker = snapshots.filter(tuple => tuple.config.configurable?.checkpoint_ns);
  assert.equal(new Set(worker.map(tuple => tuple.config.configurable?.checkpoint_ns)).size, 1);
  const branches = worker.map(tuple => tuple.checkpoint);
  assert.deepEqual(branches.map(branch => branch.id), [heads.get('C'), heads.get('B'), heads.get('A')]);
  const [c, b, a] = branches.map(branch => branch.channel_values.messages);
  assert.ok(Array.isArray(a) && Array.isArray(b) && Array.isArray(c));
  assert.deepEqual(c.map(message => message.text), ['Summary A', 'C']);
  assert.deepEqual(b.map(message => message.text), ['Summary A', 'B']);
  const [, call, receipt] = a;
  assert.ok(AIMessage.isInstance(call) && ToolMessage.isInstance(receipt));
  assert.deepEqual([call.id, call.tool_calls?.[0].id, receipt.id, receipt.tool_call_id, receipt.text],
    ['action-a', 'call-a', 'receipt-a', 'call-a', 'original A']);
});
