import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { createRunSupervisorAgent } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent';
import type { RunSupervisorRunner } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import { Script, call } from '../queue-root-fixture';
import type { fixture } from './fixture';

export type Snapshot = { digest?: string; summary?: Promise<string> };

// Start at a known point in a real investigation. Only the setup is scripted.
// Both executions make the same real, isolated writes. After the cut all
// decisions (including any further delegations) belong to the live model.
export function prepare(task: ReturnType<typeof fixture>, model: BaseChatModel, snapshot: Snapshot) {
  const entry = createRunSupervisorAgent({ model: new Script([
    call('update_plan', { add: [{ capability: 'general', objective: '核对并登记本批冷链货单，报告登记明细' }] }),
    ids => call('delegate_capability', { item: ids.general, briefing: task.objective }),
  ]) });
  const live = createRunSupervisorAgent({ model });
  const runner: RunSupervisorRunner = {
    invoke: (input, config) => (input.mode === 'entry' ? entry : live).invoke(input, config),
  };
  const replies = task.cursors.slice(0, 6).map(cursor => call('read_manifest', { cursor }));
  replies.splice(1, 0, call('register_shipment', { shipment: task.active[0].shipment }));
  replies.forEach((m, i) => { m.tool_calls![0].id = 'history-' + i; });
  // A scaled provider measurement plus the sixth page crosses the watermark.
  replies.at(-1)!.usage_metadata = { input_tokens: 6200, output_tokens: 10, total_tokens: 6210 };
  const shared = async (input: BaseMessage[], summarize: () => Promise<string>) => {
    assert.equal(replies.length, 0);
    const digest = createHash('sha256').update(JSON.stringify(input.map(m =>
      [m.type, m.name, m.text, AIMessage.isInstance(m) ? m.tool_calls : undefined]))).digest('hex');
    snapshot.digest ??= digest;
    assert.equal(digest, snapshot.digest, 'paired private histories diverged');
    snapshot.summary ??= summarize();
    return snapshot.summary;
  };
  return { runner, replies, shared };
}
