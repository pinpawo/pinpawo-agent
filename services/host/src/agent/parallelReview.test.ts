import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import { buildReviewSpec, compileAgentRegistry, defineInstructionDocument, readCapabilityExecutions } from '@pinpawo/pet-agent';
import { z } from 'zod';
import { visibleItems } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { FileSaver } from '../fileSaver';
import type { AgentChannelSetup } from './agentChannel';
import { HostGraphService } from './agentGraphService';
import { runAgentSessionTurn, type AgentSessionTurnRequest } from './chatSessionAdapter';

const desks = ['north', 'east'];
const goal = 'Issue one permit per desk.';

class Model extends BaseChatModel {
  constructor(private readonly reply: (messages: BaseMessage[], action?: string) => AIMessage) { super({}); }
  _llmType() { return 'parallel-review'; }
  bindTools(tools: { name?: string }[]) {
    const action = tools.find(tool => tool.name?.startsWith('issue_'))?.name;
    return action ? new Model(messages => this.reply(messages, action)) : this;
  }
  async _generate(messages: BaseMessage[]) {
    const message = this.reply(messages);
    return { generations: [{ message, text: message.text }] };
  }
}

function fixture(issue: (name: string, signal?: AbortSignal) => string | Promise<string>) {
  const proposed = new Set<string>();
  const registry = compileAgentRegistry({
    capabilities: desks.map(name => ({ name, description: name, uses: [name],
      instructions: defineInstructionDocument({ content: 'Issue a permit.' }) })),
    toolkits: desks.map(name => ({ name, description: name, tools: [{
      tool: tool((_, runtime: ToolRuntime) => issue(name, runtime.signal ?? runtime.config?.signal), {
        name: 'issue_' + name, description: 'Issue a permit.', schema: z.object({}),
      }),
      review: { request: () => {
        proposed.add(name);
        return buildReviewSpec({ view: { kind: 'plain', body: name }, options: [
          { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
          { id: 'reject', label: 'Reject', decision: { type: 'reject' } },
        ] });
      } },
    }] })),
  });
  const answer = new Model(() => new AIMessage({ content: '', tool_calls: [
    { id: 'entry', name: 'plan_request', args: { goal } },
  ] }));
  let step = 0;
  const act = new Model(messages => {
    if (++step === 1) return new AIMessage({ content: '', tool_calls: [{
      id: 'plan', name: 'update_plan', args: { add: desks.map(capability => ({ capability, objective: capability })) },
    }] });
    if (step === 2) return new AIMessage({ content: '', tool_calls: visibleItems(messages).map(item =>
      ({ id: 'delegate-' + item.id, name: 'delegate_capability', args: { item: item.id } })) });
    return new AIMessage('Done.');
  });
  // Both Workers reuse the same provider tool-call ID.
  const subagent = new Model((messages, action) => ToolMessage.isInstance(messages.at(-1))
    ? new AIMessage(messages.at(-1)!.text)
    : new AIMessage({ content: '', tool_calls: [{ id: 'same-call-id', name: action!, args: {} }] }));
  return { registry, models: { answer, act, subagent }, proposed };
}

for (const [storage, first, second] of [
  ['file', 'approve', 'approve'], ['file', 'approve', 'reject'], ['file', 'cancel', 'approve'],
  ['file', 'approve', 'cancel'], ['file', 'reject', 'approve'],
  ['memory', 'reject', 'approve'], ['memory', 'approve', 'cancel'],
] as const) {
  test(`parallel Worker review resumes one address at a time through ${storage} (${first}, ${second})`, async t => {
    const issued: string[] = [];
    const permits = new Map(desks.map(desk => [desk, randomUUID()]));
    const { registry, models, proposed } = fixture(name => { issued.push(name); return permits.get(name)!; });
    const threadId = 'parallel-review';
    const memory = new MemorySaver();
    const dir = mkdtempSync(join(tmpdir(), 'pinpawo-parallel-review-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const setup = (): AgentChannelSetup => ({
      registry, graphConfig: { models, checkpoint: storage === 'file' ? new FileSaver(join(dir, 'state.json')) : memory },
      input: { threadId, messages: [new HumanMessage(goal)], globalReviewPolicy: { mode: 'require_authorization' } },
      interfaceContext: { kind: 'tui', threadId, capabilities: { humanReview: true, sessionAuthorization: false } },
    });
    const read = () => new HostGraphService().readThreadState(setup());
    const turn = (request: AgentSessionTurnRequest) => runAgentSessionTurn({
      request, setup: setup(), graphService: new HostGraphService(), isCurrent: () => true, emitEvent: () => {},
    });
    let result = await turn({ kind: 'user_message', requestId: 'start', message: goal });
    assert.deepEqual(proposed, new Set(desks), 'both Workers must be waiting before the first decision');
    let previous: { interruptId: string; reviewId: string } | undefined;
    const approved: string[] = [];
    const expected = new Map<string, string>();
    for (const decision of [first, second]) {
      assert.equal(result.status, 'waiting');
      const { messages, pendingInterrupt: pending } = await read();
      assert.deepEqual(readCapabilityExecutions(messages).map(r => r.execution.capability), [...expected.keys()]);
      assert.ok(pending);
      assert.equal(pending.interruptId, result.pendingInterrupt.interruptId);
      assert.equal(pending.payload.reviews.length, 1);
      const review = pending.payload.reviews[0];
      const desk = desks.find(name => review.id.includes('issue_' + name + ':'));
      assert.ok(desk && !expected.has(desk));
      if (previous) {
        assert.notEqual(previous.interruptId, pending.interruptId);
        // A late answer to the closed interrupt must leave its sibling waiting.
        const late = await turn({ kind: 'resume', requestId: 'late', resume: {
          interruptId: previous.interruptId,
          value: { decisions: [{ reviewId: previous.reviewId, selectedOptionId: 'approve' }] },
        } });
        assert.equal(late.status, 'waiting');
        assert.equal(late.pendingInterrupt.interruptId, pending.interruptId);
        // Routing to the new interrupt cannot authorize it with the old review.
        const stale = await turn({ kind: 'resume', requestId: 'stale', resume: {
          interruptId: pending.interruptId,
          value: { decisions: [{ reviewId: previous.reviewId, selectedOptionId: 'approve' }] },
        } });
        assert.equal(stale.status, 'waiting');
        assert.equal(stale.pendingInterrupt.interruptId, pending.interruptId);
        assert.equal(stale.pendingInterrupt.payload.reviews[0].id, review.id);
      }
      previous = { interruptId: pending.interruptId, reviewId: review.id };
      assert.deepEqual(issued, approved);
      if (decision === 'approve') approved.push(desk);
      expected.set(desk, decision);
      result = await turn({ kind: 'resume', requestId: desk, resume: {
        interruptId: pending.interruptId, value: decision === 'cancel' ? { action: 'cancel' }
          : { decisions: [{ reviewId: review.id, selectedOptionId: decision }] },
      } });
    }
    assert.equal(result.status, 'completed');
    if (approved.length === 1) assert.ok(result.reply.includes(permits.get(approved[0])!));
    const final = await read();
    assert.equal(final.pendingInterrupt, null);
    assert.deepEqual(issued, approved);
    const receipts = readCapabilityExecutions(final.messages);
    assert.equal(receipts.length, 2);
    assert.deepEqual(new Map(receipts.map(({ execution, result }) =>
      [execution.capability, result.reviewDecision ?? 'approve'])), expected);
  });
}

test('a fresh Host turn after abort sees the completed parallel permit and issues only the missing one',
  t => afterAbort(t, 'continue'));
test('a changed goal after abort keeps the completed permit without restarting the cancelled Worker',
  t => afterAbort(t, 'cancel'));

async function afterAbort(t: TestContext, action: 'continue' | 'cancel') {
  const dir = mkdtempSync(join(tmpdir(), 'pinpawo-parallel-abort-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const issued: { desk: string; code: string }[] = [];
  const issue = (desk: string) => {
    const code = randomUUID();
    issued.push({ desk, code });
    return code;
  };
  const setup = ({ registry, models }: ReturnType<typeof fixture>, signal?: AbortSignal): AgentChannelSetup => ({
    registry, graphConfig: { models, checkpoint: new FileSaver(path) },
    input: { threadId: 'parallel-abort', messages: [], signal, globalReviewPolicy: { mode: 'full_access' } },
  });
  const turn = (setup: AgentChannelSetup, message: string) => runAgentSessionTurn({
    request: { kind: 'user_message', requestId: randomUUID(), message },
    setup, graphService: new HostGraphService(), isCurrent: () => !setup.input.signal?.aborted, emitEvent: () => {},
  });
  const abort = new AbortController();
  let inFlight = false;
  const first = fixture(async (desk, signal) => {
    if (desk === 'east') {
      assert.ok(signal);
      inFlight = true;
      try { await delay(60_000, undefined, { signal }); }
      finally { inFlight = false; }
    }
    return issue(desk);
  });
  const running = setup(first, abort.signal);
  const interrupted = turn(running, goal).catch((error: unknown) => {
    if (error instanceof Error && error.name === 'AbortError') return { status: 'interrupted' };
    throw error;
  });
  try {
    const deadline = performance.now() + 30_000;
    while (true) {
      if (inFlight && issued.length) {
        const { messages } = await new HostGraphService().readThreadState(setup(first));
        const receipts = readCapabilityExecutions(messages);
        if (receipts.length === 1 && receipts[0].result.delivery?.text.includes(issued[0].code)) break;
      }
      assert.ok(performance.now() < deadline, 'the first permit must be durable while its sibling is running');
      await delay(10);
    }
    assert.ok(inFlight);
  } finally {
    abort.abort();
    assert.equal((await interrupted).status, 'interrupted');
  }
  assert.equal(await new HostGraphService().settleAbortedRun(running), null);
  assert.deepEqual(issued.map(i => i.desk), ['north']);
  assert.equal(inFlight, false);

  // Rebuild the graph, models, registry and FileSaver. Only the checkpoint can
  // carry the previously generated permit into the next Supervisor request.
  const next = fixture(issue);
  const request = action === 'continue' ? '继续' : '取消东仓，只报已签发的北仓编号。';
  next.models.answer = new Model(() => new AIMessage({ content: '', tool_calls: [
    { id: 'next', name: 'continue', args: action === 'continue' ? {} : { goal: request } },
  ] }));
  const requests: BaseMessage[][] = [];
  next.models.act = new Model(messages => {
    requests.push(messages);
    if (requests.length > 1) return new AIMessage(
      readCapabilityExecutions(messages).map(r => r.result.delivery?.text).join('\n'));
    const east = visibleItems(messages).find(item => item.capability === 'east');
    assert.ok(east);
    if (action === 'cancel') return new AIMessage({ content: '', tool_calls: [
      { id: 'cancel', name: 'update_plan', args: { remove: [east.id] } },
    ] });
    return new AIMessage({ content: '', tool_calls: [
      { id: 'remaining', name: 'delegate_capability', args: { item: east.id } },
    ] });
  });
  const result = await turn(setup(next), request);
  assert.equal(result.status, 'completed');
  assert.ok(result.reply.includes(issued[0].code));
  assert.equal(requests[0].filter(message => message.text.includes(issued[0].code)).length, 1);
  const expected = action === 'continue' ? ['north', 'east'] : ['north'];
  assert.deepEqual(issued.map(i => i.desk), expected);
  const final = await new HostGraphService().readThreadState(setup(next));
  const receipts = readCapabilityExecutions(final.messages);
  assert.deepEqual(receipts.map(r => r.execution.capability), expected);
  if (action === 'continue') assert.notEqual(receipts[0].metadata.runId, receipts[1].metadata.runId);
  else assert.deepEqual(final.currentPlan?.items.map(item => item.capability), ['north']);
}
