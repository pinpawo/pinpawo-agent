import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { Command, MemorySaver } from '@langchain/langgraph';
import { isContextCompactionMessage } from '../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { readPendingInterrupt } from '../../../packages/pet-agent/src/agent/orchestrator/interrupt';
import { readReplyDeliverables } from '../../../packages/pet-agent/src/agent/orchestrator/replyDeliverables';
import { ORCHESTRATOR_MAX_ITERATIONS } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/constants';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { call, fixture, Issuer, Script, type Effect } from './queue-root-fixture';
import { queueRootRunner } from './queue-root-runner';

const goal = 'Issue one receipt each for north and east.';
const desks = ['north', 'east'];
const ids = ['q1-1', 'q1-2'];
const delegate = (item: string) => call('delegate_capability', { item });
const batch = (...calls: AIMessage[]) => new AIMessage({
  content: '', tool_calls: calls.flatMap(message => message.tool_calls!),
});
const input = () => buildOrchestratorRunInput([new HumanMessage(goal)]);

function thread(mode: 'guard' | 'serial', replies: AIMessage[], review = false) {
  const ledger: Effect[] = [];
  const checkpoint = new MemorySaver();
  const config = { configurable: { thread_id: randomUUID(), registry: fixture('boundary', ledger, review, true),
    ...(review && { reviewCapabilities: { humanReview: true, sessionAuthorization: false },
      globalReviewPolicy: { mode: 'require_authorization' } }),
  } };
  const add = desks.map(capability => ({ capability, objective: 'Issue ' + capability }));
  const act = new Script([call('update_plan', { add }), ...replies]);
  const answer = new Script([call('plan_request', { goal }), call('continue')]);
  const runSupervisorRunner = queueRootRunner(act, 'q1', mode);
  const open = () => createOrchestratorGraph({
    checkpoint, runSupervisorRunner, contextWindowTokens: 12_000,
    models: { act, answer, subagent: new Issuer(), observe: new Script([new AIMessage('Old conversation.')]) },
  });
  return { open, config, ledger };
}

// Identical native model responses isolate the batch policy from model variance.
for (const mode of ['guard', 'serial'] as const) {
  test(`${mode}: two delegations retain call and receipt identity`, async () => {
    const request = batch(...ids.map(delegate));
    const { open, config, ledger } = thread(mode, [request, new AIMessage('Stop here.')]);
    const out = await open().invoke(input(), config);
    const calls = request.tool_calls!.map(c => c.id);
    const receipts = readCapabilityExecutions(out.messages);
    assert.deepEqual(ledger.map(effect => effect.desk), mode === 'serial' ? desks : []);
    assert.deepEqual(receipts.map(r => r.call.id), mode === 'serial' ? calls : []);
    assert.deepEqual(receipts.map(r => r.execution.workItemId), mode === 'serial' ? ids : []);
    assert.deepEqual(receipts.map(r => r.execution.delegationId), ledger.map(effect => effect.delegationId));
    const errors = out.messages.filter(ToolMessage.isInstance).filter(m => m.status === 'error');
    assert.deepEqual(errors.map(m => m.tool_call_id).sort(), mode === 'guard' ? calls.sort() : []);
    assert.equal(out.runPendingDelegation, null);
  });

  test(`${mode}: a change and delegation in one response`, async () => {
    const request = batch(call('update_plan', { remove: [ids[0]] }), delegate(ids[1]));
    const { open, config, ledger } = thread(mode, [request, new AIMessage('Stop here.')]);
    const out = await open().invoke(input(), config);
    assert.deepEqual(ledger.map(e => e.desk), mode === 'serial' ? ['east'] : []);
    assert.equal(out.runSupervisorState.plan[0].status, mode === 'serial' ? 'superseded' : 'pending');
  });
}

test('serial: revalidate the next target and drop the tail after a failed selection', async () => {
  const request = batch(call('update_plan', { remove: [ids[0]] }), ...ids.map(delegate));
  const { open, config, ledger } = thread('serial', [request, new AIMessage('Stop here.')]);
  const out = await open().invoke(input(), config);
  assert.equal(out.runSupervisorState.plan[0].status, 'superseded');
  assert.deepEqual(ledger, []);
  assert.deepEqual(readCapabilityExecutions(out.messages), []);
});

for (const decision of ['approve', 'reject', 'cancel'] as const) {
  test(`serial: ${decision} resolves the exact paused item before any later work`, async () => {
    const request = batch(...ids.map(delegate));
    const approved = decision === 'approve';
    const { open, config, ledger } = thread('serial', [
      request, ...(approved ? [call('update_plan', { complete: ids })] : []), new AIMessage('Stop here.'),
    ], true);
    let out = await open().invoke(input(), config);
    for (let i = 0; i < (approved ? 2 : 1); ++i) {
      const paused = await open().getState(config);
      const pending = readPendingInterrupt(paused);
      assert.ok(pending);
      assert.equal(paused.values.runPendingDelegation.item.id, ids[i]);
      assert.equal(paused.values.runPendingDelegation.toolCallId, request.tool_calls![i].id);
      assert.deepEqual(ledger.map(e => e.desk), desks.slice(0, i));
      const response = decision === 'cancel' ? { action: 'cancel' }
        : { decisions: [{ reviewId: pending.payload.reviews[0].id, selectedOptionId: decision }] };
      out = await open().invoke(new Command({ resume: { [pending.interruptId]: response } }), config);
    }
    assert.equal(readPendingInterrupt(await open().getState(config)), null);
    assert.equal(out.runPendingDelegation, null);
    const receipts = readCapabilityExecutions(out.messages);
    assert.deepEqual(receipts.map(r => r.execution.workItemId), approved ? ids : ids.slice(0, 1));
    assert.deepEqual(ledger.map(e => e.desk), approved ? desks : []);
    assert.deepEqual(readReplyDeliverables(out.messages.at(-1)),
      approved ? desks.map(desk => ({ uri: 'artifact://test/' + desk + '/1' })) : []);
    if (!approved) {
      assert.equal(receipts[0].result.reviewDecision, decision);
      await open().invoke(buildOrchestratorRunInput([new HumanMessage('Only check status.')]), config);
      assert.equal(readPendingInterrupt(await open().getState(config)), null);
      assert.deepEqual(ledger, []);
    }
  });
}

test('serial: budget stop preserves unmarked evidence through compaction without replaying the tail or old attachment', async () => {
  const { open, config, ledger } = thread('serial', [
    batch(...ids.map(delegate)), call('update_plan', { complete: [ids[0]] }), new AIMessage('Recorded.'),
  ]);
  const stopped = await open().invoke({ ...input(), runIterationCount: ORCHESTRATOR_MAX_ITERATIONS - 1 }, config);
  assert.equal(stopped.runIterationCount, ORCHESTRATOR_MAX_ITERATIONS);
  assert.equal(stopped.runPendingDelegation, null);
  assert.deepEqual(stopped.runSupervisorState.plan.map(item => item.status), ['pending', 'pending']);
  const saved = await open().getState(config);
  const receipts = readCapabilityExecutions(saved.values.messages);
  assert.equal(receipts.length, 1);
  assert.deepEqual(receipts[0].result.deliverables, [{ uri: 'artifact://test/north/1' }]);
  // Move that receipt beyond the recent suffix and cross Root's provider-usage watermark.
  const history = Array.from({ length: 12 }, () => new AIMessage('Earlier context.'));
  history.at(-1)!.usage_metadata = { input_tokens: 11_000, output_tokens: 1, total_tokens: 11_001 };
  const next = await open().invoke(buildOrchestratorRunInput([
    ...history, new HumanMessage('Record the previous delivery. Keep east on hold.'),
  ]), config);
  assert.notEqual(next.runId, stopped.runId);
  assert.ok(next.messages.some(isContextCompactionMessage));
  assert.deepEqual(readCapabilityExecutions(next.messages), receipts);
  assert.deepEqual(next.runSupervisorState.plan.map(item => item.status), ['completed', 'pending']);
  assert.deepEqual(ledger.map(e => e.desk), ['north']);
  assert.deepEqual(readReplyDeliverables(next.messages.at(-1)), []);
});
