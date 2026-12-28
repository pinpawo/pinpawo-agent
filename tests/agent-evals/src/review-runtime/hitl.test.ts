import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { Command, END, isInterrupted, MemorySaver, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { humanInTheLoopMiddleware, type HITLRequest } from 'langchain';
import { z } from 'zod';
import { createEntryGoal } from '../../../../packages/pet-agent/src/agent/messages';
import { selectCapabilityMessages } from '../../../../packages/pet-agent/src/agent/orchestrator/messageViews';
import { createToolkitReviewMiddleware } from '../../../../packages/pet-agent/src/agent/orchestrator/toolkitReviewMiddleware';
import { createSubagent } from '../../../../packages/pet-agent/src/subagent/createSubagent';
import { buildReviewSpec, isHumanReviewBatchInterruptPayload } from '../../../../packages/pet-agent/src/types/reviewSpec';
import { call, Script } from '../queue-root-fixture';

const names = ['issue_north', 'issue_east'];
const goal = 'Issue both permits.';

// One real Worker proposes two tools in the same model response. Both arms use
// createSubagent's LangChain createAgent with the same scripted follow-up.
async function observe(arm: 'current' | 'native', scenario: 'approve' | 'reject' | 'retry' | 'exempt') {
  const executed: string[] = [];
  const tools = names.map(name => tool(() => {
    executed.push(name);
    return name;
  }, { name, description: 'Issue a permit.', schema: z.object({}) }));
  const reviewed = scenario === 'exempt' ? names.slice(1) : names;
  const model = new Script([
    new AIMessage({ content: '', tool_calls: names.map(name => ({ name, args: {}, id: name })) }),
    ...(scenario === 'retry' ? [call('issue_east')] : []),
    new AIMessage('Done'),
  ]);
  const toolkit = { name: 'permits', description: 'Permits', tools: tools.map(tool => ({ tool })) };
  const graph = new StateGraph(MessagesAnnotation)
    .addNode('worker', async ({ messages }, runnableConfig) => {
      const review = arm === 'native'
        ? humanInTheLoopMiddleware({ interruptOn: Object.fromEntries(reviewed.map(name =>
          [name, { allowedDecisions: ['approve', 'reject'] }])) })
        : createToolkitReviewMiddleware(reviewed.map(toolName => ({
          toolkit, toolName, reviewPolicy: { request: () => buildReviewSpec({
            view: { kind: 'plain', body: toolName },
            options: [
              { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
              { id: 'reject', label: 'Reject', decision: { type: 'reject' } },
            ],
          }) },
        })), { models: { act: model }, messages, globalReviewPolicy: { mode: 'require_authorization' } });
      assert.ok(review);
      const { messages: modelHistory, briefing } = selectCapabilityMessages({
        history: [...messages, createEntryGoal('run', goal)],
        delegation: { id: 'worker', runId: 'run', task: goal, briefing: '' },
      });
      const worker = await createSubagent({
        model, tools, messages: [...messages, briefing], promptSections: [], middleware: [review], runnableConfig,
        continuation: {
          scope: { lane: 'capability:permits', runId: 'run', delegationId: 'worker' },
          modelHistory, briefing, readDeliverableUris: () => [],
        },
      });
      return { messages: worker.messages };
    })
    .addEdge(START, 'worker').addEdge('worker', END).compile({ checkpointer: new MemorySaver() });
  const config = { configurable: { thread_id: 'one-worker' } };
  const paused = await graph.invoke({ messages: [new HumanMessage(goal)] }, config);
  assert.ok(isInterrupted(paused));
  assert.equal(paused.__interrupt__.length, 1);
  assert.deepEqual(executed, []);
  const { id, value } = paused.__interrupt__[0];
  assert.ok(id);
  // One addressed submission. Reject only east so the middleware has to
  // decide what happens to the approved (or exempt) north call.
  const choice = (name: string) => scenario !== 'approve' && name === 'issue_east' ? 'reject' : 'approve';
  let decisions;
  if (arm === 'native') {
    const { actionRequests } = value as HITLRequest;
    assert.deepEqual(actionRequests.map(action => action.name), reviewed);
    decisions = actionRequests.map(({ name }) => ({ type: choice(name) }));
  } else {
    assert.ok(isHumanReviewBatchInterruptPayload(value));
    assert.deepEqual(value.reviews.map(r => r.pendingAction?.toolName), reviewed);
    decisions = value.reviews.map(({ review }, i) => ({ reviewId: review.id, selectedOptionId: choice(reviewed[i]) }));
  }
  const result = await graph.invoke(new Command({ resume: { [id]: { decisions } } }), config);
  return {
    executed: executed.sort(), modelCalls: model.inputs.length,
    reviewsAfterSubmit: isInterrupted(result) ? result.__interrupt__.length : 0,
    calls: result.messages.flatMap(m => AIMessage.isInstance(m) ? m.tool_calls?.map(c => c.id) ?? [] : []),
    receipts: result.messages.filter(ToolMessage.isInstance).map(m => m.tool_call_id),
    visibleReceipts: model.inputs[1]?.filter(ToolMessage.isInstance).map(m => m.tool_call_id),
  };
}

for (const arm of ['current', 'native'] as const) {
  test(`${arm} runs each tool once after one submission approving both`, async () => {
    const result = await observe(arm, 'approve');
    assert.deepEqual(result.executed, [...names].sort());
    assert.equal(result.reviewsAfterSubmit, 0);
    assert.equal(result.modelCalls, 2);
  });

  test(`${arm} checks the approved sibling when only east is refused`, async () => {
    const result = await observe(arm, 'reject');
    assert.deepEqual(result.executed, arm === 'current' ? ['issue_north'] : []);
    assert.equal(result.reviewsAfterSubmit, 0);
    assert.equal(result.modelCalls, 2);
    assert.deepEqual(result.receipts.sort(), arm === 'current' ? [...names].sort() : ['issue_east']);
    assert.deepEqual(result.calls.sort(), result.receipts);
    assert.deepEqual(result.visibleReceipts?.sort(), result.receipts);
  });

  test(`${arm} exposes whether a rejected proposal can immediately request another review`, async () => {
    const result = await observe(arm, 'retry');
    assert.deepEqual(result.executed, arm === 'current' ? ['issue_north'] : []);
    assert.equal(result.reviewsAfterSubmit, arm === 'current' ? 0 : 1);
  });

  test(`${arm} checks tool pairing when the rejected batch includes an exempt call`, async () => {
    const result = await observe(arm, 'exempt');
    assert.deepEqual(result.executed, arm === 'current' ? ['issue_north'] : []);
    assert.deepEqual(result.calls, names);
    assert.deepEqual(result.receipts.sort(), arm === 'current' ? [...names].sort() : ['issue_east']);
    // The Worker view drops the incomplete native pair, including the rejection.
    assert.deepEqual(result.visibleReceipts?.sort(), arm === 'current' ? [...names].sort() : []);
  });
}
