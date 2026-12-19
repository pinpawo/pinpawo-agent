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

for (const storage of ['file', 'memory']) {
  for (const outcome of ['approve', 'reject-last', 'reject-first', 'interrupt_run']) {
    test(`parallel Worker reviews use one form through ${storage} (${outcome})`, async t => {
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
      const forms: string[][] = [];
      const turn = (request: AgentSessionTurnRequest) => runAgentSessionTurn({
        request, setup: setup(), graphService: new HostGraphService(), isCurrent: () => true,
        emitEvent: event => {
          if (event.type === 'interrupt.requested') {
            forms.push(event.pendingInterrupt.payload.interactions.map(i => i.interactionId));
          }
        },
      });
      const start = await turn({ kind: 'user_message', requestId: 'start', message: goal });
      assert.equal(start.status, 'waiting');
      assert.deepEqual(proposed, new Set(desks));
      const { interruptId, payload: { reviews } } = start.pendingInterrupt;
      const ids = reviews.map(r => r.id);
      assert.equal(ids.length, 2);
      assert.equal(new Set(ids).size, 2);
      assert.deepEqual(forms, [ids]);
      assert.deepEqual(issued, []);
      const submit = (value: unknown, id = interruptId) => turn({
        kind: 'resume', requestId: randomUUID(), resume: { interruptId: id, value },
      });
      const decisions = ids.map(reviewId => ({ reviewId, selectedOptionId: 'approve' }));
      if (outcome === 'approve') {
        // A malformed answer must not consume even the valid first approval.
        for (const [value, id] of [
          [{ decisions: decisions.slice(0, 1) }],
          [{ decisions }, 'stale-form'],
          [{ decisions: [decisions[0], { ...decisions[1], reviewId: 'stale-review' }] }],
          [{ decisions: [decisions[0], { ...decisions[1], selectedOptionId: 'unknown' }] }],
        ] as const) {
          const previousForms = forms.length;
          const invalid = await submit(value, id);
          assert.equal(invalid.status, 'waiting');
          assert.equal(invalid.pendingInterrupt.interruptId, interruptId);
          assert.deepEqual(forms.slice(previousForms), [ids]);
          const state = await read();
          assert.deepEqual(state.pendingInterrupt, start.pendingInterrupt);
          assert.deepEqual(readCapabilityExecutions(state.messages), []);
          assert.deepEqual(issued, []);
        }
      }

      const rejected = outcome === 'reject-first' ? 0 : outcome === 'reject-last' ? 1 : -1;
      if (rejected >= 0) {
        decisions[rejected].selectedOptionId = 'reject';
        decisions.length = rejected + 1;
      }
      const before = forms.length;
      const result = await submit(outcome === 'interrupt_run' ? { action: 'interrupt_run' } : { decisions });
      assert.equal(forms.length, before, 'one valid submission must settle every pending Worker');
      const final = await read();
      assert.equal(final.pendingInterrupt, null);
      assert.equal(final.acceptsResume, false);
      const receipts = readCapabilityExecutions(final.messages);
      if (outcome === 'interrupt_run') {
        assert.equal(result.status, 'interrupted');
        assert.deepEqual(receipts, []);
        assert.deepEqual(issued, []);
        return;
      }
      assert.equal(result.status, 'completed');
      assert.equal(receipts.length, 2);
      assert.deepEqual(issued.sort(), outcome === 'approve' ? [...desks].sort() : []);
      for (const { execution, result: receipt } of receipts) {
        if (outcome === 'approve') {
          assert.equal(receipt.delivery?.text, permits.get(execution.capability));
        } else {
          const view = reviews[rejected].view;
          assert.equal(view.kind, 'plain');
          assert.equal(receipt.reviewDecision, execution.capability === view.body ? 'reject' : 'cancel');
        }
      }
    });
  }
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
  const service = new HostGraphService();
  await service.endRun(running);
  const closed = await service.readThreadState(setup(first));
  assert.equal(closed.pendingInterrupt, null);
  assert.equal(closed.acceptsResume, false);
  assert.deepEqual(readCapabilityExecutions(closed.messages).map(r => r.result.delivery?.text), [issued[0].code]);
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
