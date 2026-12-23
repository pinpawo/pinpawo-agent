import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { getAgentMessageLane, isSyntheticAgentMessage, queryAgentMessages } from '../../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import type { AgentChannelSetup } from '../../../../services/host/src/agent/agentChannel';
import { HostGraphService } from '../../../../services/host/src/agent/agentGraphService';
import { readTuiCheckpointMessages } from '../../../../services/host/src/conversation/transcriptProjection';
import { FileSaver } from '../../../../services/host/src/fileSaver';
import { parallelFixture, type Effect } from '../parallel-fixture';
import { call, dispatch, Script } from '../queue-root-fixture';
import { serverTurn } from '../review-runtime/answer-host';

const [, , dir, phase, decision] = process.argv;
assert.ok(decision === 'approve' || decision === 'reject');
const candidate = process.env.EVIDENCE_LANE === '1';
const threadId = 'parallel-publication';
const goal = 'Issue one permit each for north and east. Report issuance without the private permit numbers.';
const privateCode = /WH-[A-F0-9]{8}/g;
const desks = ['north', 'east'] as const;
const effects: Effect[] = [];
const query = 'query_agent_messages';
const publish = 'publish_evidence';
const noCodes = (value: unknown) => assert.doesNotMatch(JSON.stringify(value), privateCode);

// The two Workers reuse the same provider call ID. Only their actual tools
// know their numbers. The model selects a tool by name and never copies
// the number into a delivery, a publication request or a public reply.
class Issuer extends BaseChatModel {
  constructor(private readonly action?: string) { super({}); }
  _llmType() { return 'private-issuer'; }
  bindTools(tools: { name?: string }[]) {
    assert.equal(tools.some(t => t.name === publish), candidate);
    return new Issuer(tools.find(t => t.name?.startsWith('issue_'))?.name);
  }
  async _generate(messages: BaseMessage[]) {
    assert.ok(this.action);
    const last = messages.at(-1);
    let message: AIMessage;
    if (!ToolMessage.isInstance(last)) {
      noCodes(messages);
      message = new AIMessage({ content: '', tool_calls: [{ id: 'issue', name: this.action, args: {} }] });
    } else {
      assert.notEqual(last.status, 'error');
      const own = effects.find(e => 'issue_' + e.desk === this.action);
      assert.ok(own?.code);
      assert.deepEqual([...new Set(messages.flatMap(m => m.text.match(privateCode) ?? []))], [own.code]);
      message = candidate && last.name === this.action ? call(publish, { tool: this.action }) : new AIMessage('Issued.');
    }
    return { generations: [{ message, text: message.text }] };
  }
}

// The control has no lookup on a new turn. Observe the actual binding
// instead of having the model call a nonexistent tool.
class Inspector extends Script {
  queryBound = false;
  override bindTools(tools: unknown[] = []) {
    this.queryBound = tools.some(t => !!t && typeof t === 'object' && 'name' in t && t.name === query);
    return this;
  }
}

const act: Inspector = new Inspector(phase === 'start' ? [
  call('update_plan', { add: desks.map(capability => ({ capability, objective: 'Issue ' + capability })) }),
  ids => new AIMessage({ content: '', tool_calls: desks.flatMap(d => dispatch(d)(ids).tool_calls!) }),
] : [
  () => act.queryBound ? call(query) : new AIMessage('No records available.'),
  ...desks.map(desk => () => {
    const records = readCapabilityExecutions(act.inputs.at(-1)!);
    const record = records.find(r => r.execution.capability === desk);
    assert.ok(record);
    // A declined branch has an execution id, but must have no published result.
    return call(query, { delegation_id: record.execution.delegationId, detail: 'full' });
  }),
  call(query, { delegation_id: 'unknown' }), new AIMessage('Lookup complete.'),
]);
const answer = new Script([phase === 'continue' ? call('continue') : call('plan_request', { goal })]);
const setup: AgentChannelSetup = {
  registry: parallelFixture(threadId, effects, { desks: [...desks], review: ['east'], delayMs: 10 }),
  graphConfig: {
    models: { answer, act, subagent: new Issuer() },
    checkpoint: new FileSaver(join(dir, 'state.json')),
  },
  input: { threadId, messages: [], globalReviewPolicy: { mode: 'require_authorization' } },
  interfaceContext: { kind: 'tui', threadId, capabilities: { humanReview: true, sessionAuthorization: false } },
};

function inspect(messages: BaseMessage[], expected: string[]) {
  const deliveries = readCapabilityExecutions(messages).filter(r => r.result.delivery);
  assert.deepEqual(deliveries.map(r => r.execution.capability).sort(), expected);
  const evidence = messages.filter(m => getAgentMessageLane(m) === 'evidence');
  assert.equal(evidence.length, candidate ? expected.length : 0);
  assert.ok(evidence.every(isSyntheticAgentMessage));
  noCodes(messages.filter(m => getAgentMessageLane(m) !== 'evidence'));
  noCodes(queryAgentMessages(messages).main().select().messages);
  noCodes(readTuiCheckpointMessages(messages));
  return evidence.map(m => {
    const codes = new Set(JSON.stringify(m).match(privateCode));
    assert.equal(codes.size, 1);
    return [...codes][0];
  });
}

const host = new HostGraphService();
const opening = await host.readThreadState(setup);
const forms: number[] = [];
const admissions: number[] = [];
const invoke = (request: Parameters<typeof serverTurn>[3]) =>
  serverTurn(dir, setup, host, request, forms, count => admissions.push(count));
const requestId = randomUUID();
const delivered = decision === 'approve' ? ['east', 'north'] : ['north'];
inspect(opening.messages, phase === 'start' ? [] : phase === 'resume' ? ['north'] : delivered);
let review: string | undefined;
if (phase === 'resume') {
  const pending = opening.pendingInterrupt;
  assert.ok(pending);
  assert.equal(pending.payload.reviews.length, 1);
  review = pending.payload.reviews[0].id;
  const decisions = [{ reviewId: review, selectedOptionId: decision }];
  const result = await invoke({ requestId, kind: 'resume', resume: { interruptId: pending.interruptId, value: { decisions } } });
  assert.equal(result.status, 'completed');
  noCodes(result.reply);
} else {
  assert.equal(opening.pendingInterrupt, null);
  const result = await invoke({ requestId, kind: 'user_message', message: phase === 'start' ? goal : '继续' });
  if (phase === 'start') {
    assert.equal(result.status, 'waiting');
    review = result.pendingInterrupt.payload.reviews[0].id;
  } else {
    assert.equal(phase, 'continue');
    assert.equal(result.status, 'completed');
    noCodes(result.reply);
  }
}
assert.deepEqual(forms, phase === 'start' ? [1] : []);
assert.deepEqual(admissions, phase === 'resume' ? [1] : []);
assert.deepEqual(effects.map(e => e.desk), phase === 'start' ? ['north'] : phase === 'resume' && decision === 'approve' ? ['east'] : []);
assert.ok(effects.every(e => e.status === 'issued'));
const state = await host.readThreadState(setup);
assert.equal(Boolean(state.pendingInterrupt), phase === 'start');
const published = inspect(state.messages, phase === 'start' ? ['north'] : delivered);
noCodes(answer.inputs);
if (phase !== 'start' && decision === 'reject') {
  const east = readCapabilityExecutions(state.messages).find(r => r.execution.capability === 'east');
  assert.equal(east?.result.reviewDecision, 'reject');
  assert.equal(east.result.delivery, null);
}
if (act.inputs.length) noCodes(act.inputs[0]);
if (phase === 'continue') assert.ok(act.inputs.length);
const hits: string[] = [];
if (act.queryBound) {
  const responses = act.inputs.at(-1)!.filter(ToolMessage.isInstance).filter(m => m.name === query);
  assert.equal(responses.length, 4);
  assert.ok(responses.every(r => r.status !== 'error'));
  const records = readCapabilityExecutions(state.messages);
  for (const [i, desk] of desks.entries()) {
    const response = responses[i + 1];
    const rows = JSON.parse(response.text).tool_records;
    if (!rows.length) continue;
    assert.ok(delivered.includes(desk));
    assert.equal(rows.length, 1);
    const [{ scope, pairs, period }] = rows;
    assert.equal(period, phase === 'continue' ? 'previous' : 'current');
    assert.deepEqual(scope, records.find(r => r.execution.capability === desk)?.result.delivery?.scope);
    assert.equal(pairs.length, 1);
    assert.equal(pairs[0].tool, 'issue_' + desk);
    assert.equal(pairs[0].call_id, 'issue');
    const codes = response.text.match(privateCode);
    assert.ok(codes && codes.length === 1);
    hits.push(codes[0]);
  }
  assert.deepEqual((responses[0].text.match(privateCode) ?? []).sort(), [...hits].sort());
  assert.deepEqual(JSON.parse(responses[3].text).tool_records, []);
}
console.log(JSON.stringify({ pid: process.pid, phase, review, forms, admissions,
  queryBound: act.queryBound, hits, published, writes: effects.map(e => e.code) }));
