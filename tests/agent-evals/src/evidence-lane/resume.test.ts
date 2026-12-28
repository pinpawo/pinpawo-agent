import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { getAgentMessageLane } from '../../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import type { EvidenceRecord } from '../../../../packages/pet-agent/src/agent/messages/evidence';
import { compileAgentRegistry } from '../../../../packages/pet-agent/src/agent/orchestrator/registry';
import type { AgentChannelSetup } from '../../../../services/host/src/agent/agentChannel';
import { HostGraphService } from '../../../../services/host/src/agent/agentGraphService';
import { FileSaver } from '../../../../services/host/src/fileSaver';
import { parallelFixture, type Effect } from '../parallel-fixture';
import { call, dispatch, Script } from '../queue-root-fixture';
import { serverTurn } from '../review-runtime/answer-host';

const query = 'query_agent_messages';
const goal = 'Issue one north and two east permits.';
const issue = (desk: string) => new AIMessage({
  content: 'Issuing a permit.', tool_calls: call('issue_' + desk).tool_calls,
});
const codes = (texts: string[]) => texts.flatMap(text => text.match(/WH-[A-F0-9]{8}/g) ?? []).sort();
const receipts = (records: EvidenceRecord[]) => codes(records.flatMap(record =>
  record.kind === 'progress' ? record.results.map(result => result.content) : []));

for (const [path, change, parallel, expectedOutcomes] of [
  ['AAA', 'workdir', false, ['issued', 'issued']],
  ['ABB', 'workdir', false, ['policy_block', 'issued']],
  ['ABA', 'workdir', false, ['policy_block', 'policy_block']],
  ['ABA', 'authorization', false, ['issued', 'issued']],
  ['ABA', 'workdir', true, ['policy_block', 'policy_block']],
] as const) {
  test(`Host: two approvals in one delegation, ${change} ${path}, parallel=${parallel}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'evidence-resume-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const threadId = randomUUID();
    const ledger: Effect[] = [];
    const registry = parallelFixture(threadId, ledger, { desks: ['north', 'east'], review: ['east'], delayMs: 1 });
    const revised = compileAgentRegistry({
      capabilities: registry.capabilities.map(c => c.capability),
      toolkits: registry.toolkits.map(k => ({ ...k, tools: k.tools.map(d =>
        d.review ? { ...d, review: { ...d.review, canAutoApprove: () => false } } : d) })),
    });
    assert.notEqual(registry.authorizationGeneration, revised.authorizationGeneration);

    // North keeps the lookup available even when East cannot publish anything.
    const add = ['north', 'east'].map(capability => ({ capability, objective: 'Issue ' + capability }));
    const act = new Script([
      call('update_plan', { add }),
      ...(parallel ? [(ids: Record<string, string>) => new AIMessage({
        content: '', tool_calls: add.flatMap(item => dispatch(item.capability)(ids).tool_calls!),
      })] : [dispatch('north'), dispatch('east')]),
      new AIMessage('Issued.'), call(query, { detail: 'full' }), new AIMessage('Checked.'),
    ]);
    const answer = new Script([call('plan_request', { goal }), call('continue')]);
    const north = new Script([issue('north'), new AIMessage('North issued.')]);
    // Each answer applies to the directory where its own question was issued.
    const issued = expectedOutcomes.filter(outcome => outcome === 'issued');
    const eastReport = issued.length === 2 ? 'East issued.' : 'East approvals expired.';
    const east = new Script([issue('east'), issue('east'), new AIMessage(eastReport)]);
    class Worker extends BaseChatModel {
      _llmType() { return 'reviewed-issuer'; }
      bindTools(tools: { name?: string }[]) {
        return tools.some(t => t.name === 'issue_north') ? north : east;
      }
      async _generate(): Promise<never> { throw new Error('Expected bound tools'); }
    }

    async function turn(owner: string, message?: string) {
      const host = new HostGraphService();
      const setup: AgentChannelSetup = {
        registry: change === 'authorization' && owner === 'B' ? revised : registry,
        graphConfig: { models: { act, answer, subagent: new Worker({}) }, checkpoint: new FileSaver(join(dir, 'state.json')) },
        input: { threadId, messages: [], context: { workdir: join(dir, change === 'workdir' ? owner : 'A') },
          globalReviewPolicy: { mode: 'require_authorization' } },
        interfaceContext: { kind: 'tui', threadId, capabilities: { humanReview: true, sessionAuthorization: false } },
      };
      const requestId = randomUUID();
      const { pendingInterrupt: pending } = await host.readThreadState(setup);
      assert.equal(pending?.payload.reviews.length ?? 0, message ? 0 : 1);
      const result = await serverTurn(dir, setup, host, pending ? {
        kind: 'resume', requestId, resume: { interruptId: pending.interruptId, value: {
          decisions: [{ reviewId: pending.payload.reviews[0].id, selectedOptionId: 'approve' }],
        } },
      } : { kind: 'user_message', requestId, message: message! }, [], () => {});
      const state = await host.readThreadState(setup);
      assert.equal(result.status, state.pendingInterrupt ? 'waiting' : 'completed');
      return state;
    }

    await turn('A', goal);
    await turn(path[1]);
    const { messages } = await turn(path[2]);
    const deliveries = readCapabilityExecutions(messages);
    assert.deepEqual(deliveries.map(r => r.result.delivery?.text).sort(), [eastReport, 'North issued.']);
    const eastId = deliveries.find(r => r.execution.capability === 'east')!.execution.delegationId;
    assert.deepEqual(ledger.map(e => e.desk), ['north', ...issued.map(() => 'east')]);
    assert.deepEqual(ledger.slice(1).map(e => e.delegationId), issued.map(() => eastId));
    const privateResults = east.inputs.at(-1)!.filter(ToolMessage.isInstance);
    const outcomes = privateResults.filter(m => m.name === 'issue_east').map(m =>
      m.status === 'error' ? JSON.parse(m.text).source : 'issued');
    assert.deepEqual(outcomes, expectedOutcomes);
    assert.deepEqual(codes(privateResults.map(m => m.text)), ledger.slice(1).map(e => e.code).sort());

    await turn('A', 'Continue.');
    const response = act.inputs.at(-1)!.find(m => ToolMessage.isInstance(m) && m.name === query);
    assert.ok(response && ToolMessage.isInstance(response) && response.status !== 'error');
    const published: EvidenceRecord[] = messages.filter(m => getAgentMessageLane(m) === 'evidence').map(m => JSON.parse(m.text));
    const queried: (EvidenceRecord & { period: string })[] = JSON.parse(response.text).records;
    assert.ok(queried.every(record => record.period === 'previous'));
    const expected = (path === 'AAA' ? ledger : ledger.slice(0, 1)).map(e => e.code).sort();
    assert.deepEqual({ published: receipts(published), queried: receipts(queried) },
      { published: expected, queried: expected });
    // Even if the final approval returned to A, mixed ownership must not
    // authorize an archived copy of East's public delivery.
    for (const records of [published, queried]) {
      assert.deepEqual(records.flatMap(record => record.kind === 'delivery' ? [record.delivery.text] : []).sort(),
        path === 'AAA' ? ['East issued.', 'North issued.'] : ['North issued.']);
      assert.equal(records.filter(record => record.kind === 'progress').length, expected.length);
    }
  });
}
