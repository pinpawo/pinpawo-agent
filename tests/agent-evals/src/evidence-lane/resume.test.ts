import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command, ReducedValue, StateSchema } from '@langchain/langgraph';
import { parseDeliverables, type Deliverable } from '@pinpawo/agent-contracts';
import { z } from 'zod';
import { z as stateZod } from 'zod/v4';
import { getAgentMessageLane } from '../../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { readPublishedNotes } from '../../../../packages/pet-agent/src/agent/messages/evidence';
import { readReplyDeliverables } from '../../../../packages/pet-agent/src/agent/orchestrator/replyDeliverables';
import { compileAgentRegistry } from '../../../../packages/pet-agent/src/agent/orchestrator/registry';
import type { SubagentRuntimeContext } from '../../../../packages/pet-agent/src/types/subagent';
import type { AgentChannelSetup } from '../../../../services/host/src/agent/agentChannel';
import { HostGraphService } from '../../../../services/host/src/agent/agentGraphService';
import { FileSaver } from '../../../../services/host/src/fileSaver';
import { parallelFixture, type Effect } from '../parallel-fixture';
import { call, dispatch, Script } from '../queue-root-fixture';
import { serverTurn } from '../review-runtime/answer-host';
import { assertWorkerBriefing } from './worker-briefing';

const goal = 'Issue one north and two east permits.';
const issue = (desk: string) => new AIMessage({
  content: 'Issuing a permit.', tool_calls: call('issue_' + desk).tool_calls,
});
const codes = (texts: string[]) => texts.flatMap(text => text.match(/WH-[A-F0-9]{8}/g) ?? []).sort();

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
    // The location report is published between approvals, even when the permit writes are blocked.
    const locationReport = { uri: 'artifact://east/location.txt' };
    let publications = 0;
    const location = tool((_, runtime: ToolRuntime<unknown, SubagentRuntimeContext>) => {
      publications++;
      return new Command({ update: {
        reports: [locationReport],
        messages: [new ToolMessage({ name: 'lookup_east', tool_call_id: runtime.toolCallId!,
          content: 'Read in ' + basename(runtime.context.workdir!) })],
      } });
    }, { name: 'lookup_east', description: 'Record the current location.', schema: z.object({}) });
    const fixture = parallelFixture(threadId, ledger, { desks: ['north', 'east'], review: ['east'], delayMs: 1 });
    const registry = compileAgentRegistry({
      capabilities: fixture.capabilities.map(c => c.capability),
      toolkits: fixture.toolkits.map(k => k.name === 'east' ? {
        ...k, tools: [...k.tools, { tool: location }],
        stateSchema: new StateSchema({ reports: new ReducedValue<Deliverable[], Deliverable[]>(
          stateZod.array(stateZod.object({ uri: stateZod.string() })).default([]) as never,
          { reducer: (current, next) => [...current, ...next] },
        ) }),
        getResult: state => ({ deliverables: parseDeliverables(state.reports) }),
      } : k),
    });
    const revised = compileAgentRegistry({
      capabilities: registry.capabilities.map(c => c.capability),
      toolkits: registry.toolkits.map(k => ({ ...k, tools: k.tools.map(d =>
        d.review ? { ...d, review: { ...d.review, canAutoApprove: () => false } } : d) })),
    });
    assert.notEqual(registry.authorizationGeneration, revised.authorizationGeneration);

    const add = ['north', 'east'].map(capability => ({ capability, objective: 'Issue ' + capability }));
    const act = new Script([
      call('update_plan', { add }),
      ...(parallel ? [(ids: Record<string, string>) => new AIMessage({
        content: '', tool_calls: add.flatMap(item => dispatch(item.capability)(ids).tool_calls!),
      })] : [dispatch('north'), dispatch('east')]),
      new AIMessage('Reported.'), dispatch('east'), new AIMessage('Checked.'),
    ]);
    const answer = new Script([call('plan_request', { goal }), call('continue')]);
    const north = new Script([issue('north'), new AIMessage('North issued.')]);
    // Each answer applies to the directory where its own question was issued.
    const issued = expectedOutcomes.filter(outcome => outcome === 'issued');
    const eastReport = issued.length === 2 ? 'East issued.' : 'East approvals expired.';
    const east = new Script([
      issue('east'), new AIMessage({ content: 'Checking location.', tool_calls: call(location.name).tool_calls }),
      issue('east'), new AIMessage(eastReport), new AIMessage('No further writes.'),
    ]);
    class Worker extends BaseChatModel {
      _llmType() { return 'reviewed-issuer'; }
      bindTools(tools: { name?: string }[]) {
        return tools.some(t => t.name === 'issue_north') ? north : east;
      }
      async _generate(): Promise<never> { throw new Error('Expected bound tools'); }
    }

    async function turn(environment: string, message?: string) {
      const host = new HostGraphService();
      const setup: AgentChannelSetup = {
        registry: change === 'authorization' && environment === 'B' ? revised : registry,
        graphConfig: { models: { act, answer, subagent: new Worker({}) }, checkpoint: new FileSaver(join(dir, 'state.json')) },
        input: { threadId, messages: [], context: { workdir: join(dir, change === 'workdir' ? environment : 'A') },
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

    const waiting = readCapabilityExecutions((await turn('A', goal)).messages);
    assert.deepEqual(waiting.map(r => r.execution.capability), ['north']);
    const northId = waiting[0].messageId;
    assert.ok(northId);
    assert.deepEqual(readCapabilityExecutions((await turn(path[1])).messages).map(r => r.messageId), [northId]);
    const { messages } = await turn(path[2]);
    const deliveries = readCapabilityExecutions(messages);
    assert.deepEqual(deliveries.map(r => r.result.delivery?.text).sort(), [eastReport, 'North issued.']);
    assert.equal(deliveries.find(r => r.execution.capability === 'north')?.messageId, northId);
    assert.equal(new Set(deliveries.map(r => r.messageId)).size, 2);
    for (const { messageId, call } of deliveries) {
      const receipt = act.inputs.at(-1)!.find(m => ToolMessage.isInstance(m) && m.tool_call_id === call.id);
      assert.ok(receipt?.id);
      assert.equal(receipt.id, messageId);
      assert.equal(JSON.parse(receipt.text).message_id, messageId);
    }
    const { execution: original, result } = deliveries.find(r => r.execution.capability === 'east')!;
    assert.deepEqual(result.deliverables, [locationReport]);
    assert.deepEqual(readReplyDeliverables(messages.at(-1)), [locationReport]);
    const eastId = original.delegationId;
    assert.deepEqual(ledger.map(e => e.desk), ['north', ...issued.map(() => 'east')]);
    assert.deepEqual(ledger.slice(1).map(e => e.delegationId), issued.map(() => eastId));
    const privateResults = east.inputs.at(-1)!.filter(ToolMessage.isInstance)
      .filter(m => getAgentMessageLane(m) === 'capability:east');
    const outcomes = privateResults.filter(m => m.name === 'issue_east').map(m =>
      m.status === 'error' ? JSON.parse(m.text).source : 'issued');
    assert.deepEqual(outcomes, expectedOutcomes);
    assert.deepEqual(codes(privateResults.map(m => m.text)), ledger.slice(1).map(e => e.code).sort());

    const read = 'Read in ' + (change === 'workdir' ? path[1] : 'A');
    assert.equal(privateResults.find(m => m.name === location.name)?.text, read);

    const continued = await turn('A', 'Continue.');
    const { execution: followUp, result: checked } = readCapabilityExecutions(continued.messages).at(-1)!;
    assert.equal(publications, 1);
    assert.deepEqual(checked.deliverables ?? [], []);
    assert.deepEqual(readReplyDeliverables(continued.messages.at(-1)), []);
    assert.equal(followUp.workItemId, original.workItemId);
    assert.notEqual(followUp.delegationId, eastId);
    const published = readPublishedNotes(messages);
    assert.equal(published.length, 4);
    const eastNotes = published.filter(r => r.scope.delegationId === eastId);
    const receipts = eastNotes.flatMap(r => r.results);
    const retry = east.inputs.at(-1)!;
    assertWorkerBriefing(retry, eastNotes);
    assert.deepEqual(codes(retry.map(m => m.text)), ledger.slice(1).map(e => e.code).sort());
    assert.deepEqual(readPublishedNotes(continued.messages), published);
    assert.deepEqual(receipts.map(r => [r.name, r.tool_call_id, r.status, r.content]),
      privateResults.map(m => [m.name, m.tool_call_id, m.status, m.text]));
    assert.deepEqual(codes(published.flatMap(r => r.results.map(t => t.content))), ledger.map(e => e.code).sort());
    // Both previous Workers remain native at entry and at the continued delegation boundary.
    for (const input of act.inputs.slice(-2)) {
      assert.deepEqual(readPublishedNotes(input), published);
      for (const { messageId, result } of deliveries) {
        assert.equal(input.filter(m => m.id === messageId).length, 1);
        assert.ok(input.some(m => getAgentMessageLane(m) === 'evidence' && m.text === result.delivery?.text));
      }
    }
  });
}
