import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { tool } from '@langchain/core/tools';
import { Command, MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { exactAuthorization } from '../../autoReview/reviewAuthorizations';
import { ReviewPolicies } from '../../autoReview/reviewPolicies';
import { defineInstructionDocument } from '../../types/capability';
import { getAgentMessageLane, isCapabilityMessageLane, queryAgentMessages, setAgentMessageMetadata } from '../messages';
import { isContextCompactionMessage } from './contextCompaction';
import { readCapabilityExecutionPairs, readCapabilityExecutionRecord, readCapabilityExecutions } from './executionMessages';
import { compileAgentRegistry } from './registry';
import { readReviewStopDecision } from './interrupt/reviewStop';
import { createOrchestratorGraph } from './runtime/graph';
import { planWorkForFixture } from './runSupervisor/testing';
import { buildOrchestratorRunInput, type OrchestratorStateType } from './state';

type ModelStep = (messages: BaseMessage[]) => AIMessage;

class ScriptedModel extends BaseChatModel {
  constructor(private readonly steps: ModelStep[]) { super({}); }
  _llmType() { return 'supervisor-return-trace'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    const step = this.steps.shift();
    assert.ok(step, 'Unexpected model invocation');
    const message = step(messages);
    return { generations: [{ message, text: message.text }] };
  }
}

function call(name: string, id: string, args: Record<string, unknown>, usage?: AIMessage['usage_metadata']) {
  return new AIMessage({ content: '', tool_calls: [{ name, id, args, type: 'tool_call' }], usage_metadata: usage });
}

function isWorkerVerification(message: BaseMessage) {
  return (AIMessage.isInstance(message) && message.tool_calls?.some(call => call.name === 'verify_finding'))
    || (ToolMessage.isInstance(message) && message.name === 'verify_finding');
}

const goal = 'Verify the first finding, then document the follow-up.';
const tasks = [
  { capability: 'verification', objective: 'Verify the first finding.' },
  { capability: 'verification', objective: 'Document the follow-up.' },
];
const delegationId = 'delegate-first';
const capabilityErrorNode = '__error_handler__capability';
const rootReturnNodes = ['capability', capabilityErrorNode, 'delegationBoundary', 'runSupervisor'];

for (const scenario of ['approve and compact', 'no delivery', 'unavailable', 'reject', 'cancel'] as const) {
  test(`Plan return trace: ${scenario}`, async (t) => {
    const approved = scenario === 'approve and compact';
    const unavailable = scenario === 'unavailable';
    const noDelivery = scenario === 'no delivery';
    const stopped = scenario === 'reject' || scenario === 'cancel';
    const needsApproval = approved || stopped;
    const timeline: string[] = [];
    let effects = 0;
    const allowedCapabilityNames = ['verification'];
    const verification = tool(() => {
      effects += 1;
      timeline.push('tool effect');
      return 'Finding confirmed.';
    }, { name: 'verify_finding', description: 'Verify the first finding.', schema: z.object({}) });
    const registry = compileAgentRegistry({
      toolkits: [{ name: 'local', description: 'Local fixture', tools: [{
        tool: verification, review: ReviewPolicies.required({ authorization: 'exact' }),
      }] }],
      capabilities: [{ name: 'verification', description: 'Verification', uses: ['local'],
        instructions: defineInstructionDocument({ content: 'Verify the finding.' }) }],
    });

    let dispatch: AIMessage | undefined;
    const supervisor = new ScriptedModel([
      () => call('submit_work', 'submit-two-items', { source: 'plan', tasks }),
      messages => {
        // The Supervisor catalog has already been read. Revoke the invocation's
        // authorization before the tool reaches the Root runtime check.
        if (unavailable) allowedCapabilityNames.length = 0;
        dispatch = call('delegate_capability', delegationId, planWorkForFixture(messages, tasks[0], 'Verify the finding.'));
        return dispatch;
      },
      ...(!stopped ? [
        (messages: BaseMessage[]) => {
          timeline.push('Supervisor receives result');
          assert.equal(messages.some(isWorkerVerification), false);
          const replayed = messages.flatMap(m => AIMessage.isInstance(m) ? m.tool_calls ?? [] : [])
            .filter(call => call.id === delegationId);
          assert.deepEqual(replayed, dispatch?.tool_calls);
          const receipt = messages.find(m => ToolMessage.isInstance(m) && m.tool_call_id === delegationId);
          assert.ok(receipt && ToolMessage.isInstance(receipt));
          assert.equal(readCapabilityExecutionRecord(receipt)?.kind, unavailable ? 'rejected' : 'executed');
          assert.equal(messages.some(isContextCompactionMessage), approved);
          return unavailable ? new AIMessage('Verification capability is unavailable.')
            : call('review_current', 'review-first', { completed: true, reason: 'Check returned evidence.' });
        },
      ] : []),
      ...(!stopped && !unavailable ? [
        (messages: BaseMessage[]) => {
          const review = messages.find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'review-first');
          assert.ok(review && ToolMessage.isInstance(review));
          assert.equal(review.status === 'error', noDelivery);
          timeline.push(noDelivery ? 'Supervisor review refused' : 'Supervisor review accepted');
          return new AIMessage(noDelivery ? 'No verified delivery.' : 'First finding verified.');
        },
      ] : []),
    ]);
    const executor = new ScriptedModel([
      ...(needsApproval ? [() => {
        timeline.push('Capability requests review');
        return call('verify_finding', 'verify-action', {}, approved
          ? { input_tokens: 950, output_tokens: 10, total_tokens: 960 } : undefined);
      }] : []),
      ...(!stopped && !unavailable ? [() => {
        timeline.push('Capability returns');
        return new AIMessage(noDelivery ? '' : 'Finding confirmed.');
      }] : []),
    ]);
    const graph = createOrchestratorGraph({
      models: { act: supervisor, answer: new ScriptedModel([() => call('plan_request', 'start-plan', { goal })]),
        subagent: executor, observe: new ScriptedModel(approved ? [() => {
          timeline.push('Root compacts');
          return new AIMessage('Earlier background compacted.');
        }] : []) },
      checkpoint: new MemorySaver(),
      contextWindowTokens: 1000, generationReserveTokens: 100,
      subagentContextWindowTokens: 10000, subagentGenerationReserveTokens: 100,
    });
    const config = { configurable: {
      thread_id: scenario, registry, allowedCapabilityNames, onDelegationComplete: () => { timeline.push('Root settles'); },
      reviewCapabilities: { humanReview: true, sessionAuthorization: true },
      globalReviewPolicy: { mode: 'require_authorization' },
    } };
    const updates: Array<{ node: string; fields: string[] }> = [];
    const run = async (input: Parameters<typeof graph.stream>[0]) => {
      const stream = await graph.stream(input, { ...config, streamMode: 'updates' });
      for await (const chunk of stream) {
        for (const node of rootReturnNodes) {
          const update = (chunk as Record<string, unknown>)[node];
          if (update && typeof update === 'object' && !Array.isArray(update)) {
            updates.push({ node, fields: Object.keys(update).sort() });
            if (node === 'capability' && approved && 'messages' in update) {
              const messages = update.messages as BaseMessage[];
              assert.equal(messages.filter(isWorkerVerification).length, 2);
              assert.ok(messages.some(message => ToolMessage.isInstance(message) && message.tool_call_id === delegationId));
            }
          }
        }
      }
    };

    const background = approved ? Array.from({ length: 14 }, (_, index) =>
      new AIMessage({ id: `old-${index}`, content: `Background fact ${index}.` })) : [];
    const input = buildOrchestratorRunInput([...background, new HumanMessage(goal)], { taskId: 'plan-trace-task' });
    input.runId = 'plan-trace-run';
    setAgentMessageMetadata(input.messages.at(-1)!, { runId: input.runId });
    await run(input);
    if (needsApproval) {
      const paused = await graph.getState(config);
      assert.deepEqual(paused.next, ['capability']);
      assert.equal(paused.values.runIterationCount, 0);
      assert.equal(readCapabilityExecutions(paused.values.messages).length, 0);
      assert.equal(paused.values.messages.some(isWorkerVerification), false);
      assert.equal(effects, 0);
      assert.deepEqual(timeline, ['Capability requests review']);
      const reviewResume = scenario === 'cancel' ? { action: 'interrupt_run' } : { decisions: [{
        reviewId: 'tool-review:verify_finding:verify-action',
        selectedOptionId: approved ? 'approve-and-authorize-thread' : 'reject',
      }] };
      await run(new Command({ resume: reviewResume }));
    }

    const history = [];
    for await (const checkpoint of graph.getStateHistory(config)) history.unshift(checkpoint);
    const beforeReturn = history.find(step => step.next.includes('capability'));
    const afterReturn = history.find(step => step.values.runIterationCount === 1);
    const final = history.at(-1);
    assert.ok(beforeReturn && afterReturn && final);
    const pending = beforeReturn.values.runSupervisorState as OrchestratorStateType['runSupervisorState'];
    assert.equal(pending.runId, input.runId);
    assert.equal(pending.goal, goal);
    assert.deepEqual(pending.plan.map(({ id, ...item }) => item), tasks.map(task => ({ ...task, status: 'pending' })));
    assert.notEqual(pending.plan[0].id, pending.plan[1].id);
    const rootMessage = beforeReturn.values.messages.at(-1) as BaseMessage;
    assert.ok(AIMessage.isInstance(rootMessage));
    assert.deepEqual(rootMessage.tool_calls, dispatch?.tool_calls);
    assert.deepEqual(rootMessage.tool_calls?.[0]?.args, { briefing: 'Verify the finding.' });
    assert.deepEqual(beforeReturn.values.runPendingDelegation, {
      runId: input.runId, taskId: input.taskId, toolCallId: delegationId, goal, origin: { source: 'plan' },
      item: { id: pending.plan[0].id, ...tasks[0] }, briefing: 'Verify the finding.',
    });
    assert.equal(afterReturn.values.runPendingDelegation, null);
    assert.deepEqual(afterReturn.values.runSupervisorState, pending);
    assert.deepEqual(afterReturn.next, stopped ? [] : unavailable ? ['runSupervisor'] : ['delegationBoundary']);
    const receipt = afterReturn.values.messages.find((m: BaseMessage) => ToolMessage.isInstance(m) && m.tool_call_id === delegationId);
    assert.ok(receipt);
    const result = readCapabilityExecutionRecord(receipt);
    if (unavailable) {
      assert.deepEqual(result, { kind: 'rejected', workItemId: pending.plan[0].id, goal });
    } else {
      assert.ok(result?.kind === 'executed');
      assert.equal(result.goal, goal);
      assert.equal(result.execution.workItemId, pending.plan[0].id);
      assert.equal(result.result.status, approved ? 'returned' : 'missing_deliverable');
      assert.equal(result.result.delivery?.text, approved ? 'Finding confirmed.' : undefined);
      assert.equal(result.result.reviewDecision, stopped ? scenario : undefined);
    }
    const messages: BaseMessage[] = afterReturn.values.messages;
    const returned = queryAgentMessages(messages);
    const privateWork = messages.filter(message => isCapabilityMessageLane(getAgentMessageLane(message)));
    assert.equal(returned.main().supervisor(input.runId).select().messages.some(isWorkerVerification), false);
    if (approved) {
      assert.ok(result?.kind === 'executed');
      const scoped = returned.delegation({ lane: 'capability:verification', runId: input.runId,
        delegationId: result.execution.delegationId }).select().messages;
      assert.deepEqual(scoped, privateWork);
      assert.equal(scoped.length, 2);
      const [request, response] = scoped;
      assert.ok(AIMessage.isInstance(request) && ToolMessage.isInstance(response));
      assert.deepEqual(request.tool_calls?.map(call => [call.name, call.id]), [['verify_finding', 'verify-action']]);
      assert.equal(response.tool_call_id, 'verify-action');
      assert.equal(response.text, 'Finding confirmed.');
    } else {
      assert.deepEqual(privateWork, []);
    }
    const grants = afterReturn.values.sessionToolAuthorizations.records.map(({ createdAt, ...grant }: { createdAt: string }) => grant);
    assert.deepEqual(grants, approved ? [{ toolName: 'verify_finding', matcher: exactAuthorization({}), source: 'human' }] : []);
    if (approved || noDelivery) {
      const afterBoundary = history.find(step => step.values.runIterationCount === 1 && step.next.includes('runSupervisor'));
      assert.ok(afterBoundary);
      assert.deepEqual(afterBoundary.values.runSupervisorState, pending);
      assert.deepEqual(afterBoundary.values.sessionToolAuthorizations, afterReturn.values.sessionToolAuthorizations);
      assert.equal(readCapabilityExecutions(afterBoundary.values.messages).at(-1)?.call.id, delegationId);
      assert.equal(afterBoundary.values.messages.some(isContextCompactionMessage), approved);
      if (approved) {
        assert.ok(!afterBoundary.values.messages.some((m: BaseMessage) => m.id === 'old-0'));
        assert.deepEqual(afterBoundary.values.messages.filter(isWorkerVerification).map((m: BaseMessage) => m.toDict()),
          privateWork.map(m => m.toDict()));
      }
    }
    assert.deepEqual(final.next, []);
    assert.equal(final.values.runIterationCount, 1);
    assert.equal(readReviewStopDecision(final.values.messages.at(-1)), stopped ? scenario : null);
    assert.deepEqual(final.values.runSupervisorState, approved ? {
      ...pending, plan: [{ ...pending.plan[0], status: 'completed' }, pending.plan[1]],
    } : pending);
    assert.equal(effects, approved ? 1 : 0);

    const expectedTimeline = approved ? ['Capability requests review', 'tool effect', 'Capability returns',
      'Root settles', 'Root compacts', 'Supervisor receives result', 'Supervisor review accepted']
      : noDelivery ? ['Capability returns', 'Root settles', 'Supervisor receives result', 'Supervisor review refused']
        : unavailable ? ['Supervisor receives result'] : ['Capability requests review'];
    assert.deepEqual(timeline, expectedTimeline);
    const returnNode = unavailable ? capabilityErrorNode : 'capability';
    const capabilityUpdate = updates.find(({ node }) => node === returnNode);
    assert.ok(capabilityUpdate);
    assert.deepEqual(capabilityUpdate.fields, unavailable ? ['messages', 'runIterationCount', 'runPendingDelegation', 'runSupervisorState']
      : ['messages', 'runIterationCount', 'runPendingDelegation', 'sessionToolAuthorizations']);
    const returnWrites = updates.slice(updates.indexOf(capabilityUpdate));
    assert.deepEqual(returnWrites.map(({ node }) => node), stopped ? ['capability'] : unavailable ? [capabilityErrorNode, 'runSupervisor']
      : ['capability', 'delegationBoundary', 'runSupervisor']);
    const boundaryWrites = returnWrites.find(({ node }) => node === 'delegationBoundary')?.fields;
    assert.deepEqual(boundaryWrites, approved ? ['messages'] : noDelivery ? [] : undefined);
    t.diagnostic(JSON.stringify({ writes: returnWrites, timeline, count: final.values.runIterationCount,
      grants, returnedPlan: afterReturn.values.runSupervisorState, finalPlan: final.values.runSupervisorState }));
  });
}

test('Plan return trace: a continued plan with an unavailable capability receives a Root rejection', async () => {
  const registry = compileAgentRegistry({ toolkits: [], capabilities: [{
    name: 'verification', description: 'Verification', uses: [],
    instructions: defineInstructionDocument({ content: 'Verify the finding.' }),
  }] });
  const act = new ScriptedModel([
    () => call('submit_work', 'save-plan', { source: 'plan', tasks }),
    () => new AIMessage('The plan is ready to continue.'),
    messages => call('delegate_capability', delegationId, planWorkForFixture(messages, tasks[0], 'Verify the finding.')),
    () => new AIMessage('Verification capability is unavailable.'),
  ]);
  const answer = new ScriptedModel([
    () => call('plan_request', 'start-plan', { goal }),
    () => call('continue', 'continue-plan', {}),
  ]);
  const graph = createOrchestratorGraph({ models: { act, answer, subagent: new ScriptedModel([]) },
    checkpoint: new MemorySaver() });
  const configurable = { thread_id: 'continued-unavailable-plan', registry };
  const first = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(goal)]), { configurable });
  const saved = first.runSupervisorState;
  assert.equal(saved.plan.length, tasks.length);
  assert.equal(first.runIterationCount, 0);

  const continuation = buildOrchestratorRunInput([new HumanMessage('Continue the saved plan.')]);
  const result = await graph.invoke(continuation, { configurable: { ...configurable, allowedCapabilityNames: [] } });
  const [pair] = readCapabilityExecutionPairs(result.messages);
  assert.ok(pair);
  assert.equal(pair.call.id, delegationId);
  assert.equal(pair.resultMessage.tool_call_id, delegationId);
  assert.equal(pair.resultMessage.status, 'error');
  assert.deepEqual(pair.record, { kind: 'rejected', workItemId: saved.plan[0].id, goal });
  assert.equal(result.runPendingDelegation, null);
  assert.equal(result.runIterationCount, 1);
  assert.deepEqual(result.runSupervisorState, { ...saved, runId: continuation.runId });
  assert.equal(result.messages.at(-1)?.text, 'Verification capability is unavailable.');
});
