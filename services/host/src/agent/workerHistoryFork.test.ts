import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import {
  buildOrchestratorRunInput, buildReviewCommand, compileAgentRegistry, createOrchestratorGraph,
  defineInstructionDocument, readCapabilityExecutions, readPendingInterrupt, ReviewPolicies,
} from '@pinpawo/pet-agent';
import { getAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import { planWorkForFixture } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { FileSaver } from '../fileSaver';

function call(name: string, id: string, args: Record<string, unknown> = {}) {
  return new AIMessage({ content: '', tool_calls: [{ name, id, args }] });
}

class Script extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  constructor(private readonly replies: Array<AIMessage | ((messages: BaseMessage[]) => AIMessage)>) { super({}); }
  _llmType() { return 'worker-history-fork'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push(messages);
    const reply = this.replies.shift();
    assert.ok(reply, 'Unexpected model call');
    const message = typeof reply === 'function' ? reply(messages) : reply;
    return { generations: [{ message, text: message.text }] };
  }
}

function readPairs(messages: BaseMessage[]) {
  return messages.flatMap((m, i) => {
    if (!ToolMessage.isInstance(m) || m.name !== 'read_page') return [];
    const ai = messages[i - 1];
    assert.ok(AIMessage.isInstance(ai) && ai.id && m.id);
    assert.equal(ai.tool_calls?.[0]?.id, m.tool_call_id);
    return [[ai.id, m.id, m.tool_call_id, m.text]];
  });
}

for (const scenario of ['fits', 'empty', 'truncated', 'two errors']) {
  const failures = scenario === 'fits' ? 0 : scenario === 'two errors' ? 2 : 1;
  test(`FileSaver keeps original pages and approved follow-up for the next Worker summary (${scenario})`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-history-fork-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const open = () => new FileSaver(join(dir, 'checkpoints.json'));
    const task = { capability: 'report', objective: 'Check report pages.' };
    const delegate = (id: string) => (messages: BaseMessage[]) =>
      call('delegate_capability', id, planWorkForFixture(messages, task, `Assignment ${id}`));
    const pages = [1, 2, 3];
    const receipt = (page: number) => `Private page ${page}: ` + 'entry '.repeat(3_000);
    const verified = 'Approval receipt 881';
    const effects: string[] = [];
    const registry = compileAgentRegistry({
      capabilities: [{ name: task.capability, description: task.objective, uses: ['reports'],
        instructions: defineInstructionDocument({ content: task.objective }) }],
      toolkits: [{ name: 'reports', description: task.objective, tools: [{
        tool: tool(({ page }) => { effects.push('read-' + page); return receipt(page); },
          { name: 'read_page', description: 'Read a page.', schema: z.object({ page: z.number() }) }),
      }, {
        tool: tool(() => { effects.push('verify'); return verified; },
          { name: 'verify', description: 'Verify the report.', schema: z.object({}) }),
        review: ReviewPolicies.required({ authorization: 'exact' }),
      }] }],
    });
    const options = { configurable: { thread_id: 'verify', registry,
      reviewCapabilities: { humanReview: true, sessionAuthorization: false },
      globalReviewPolicy: { mode: 'require_authorization' },
    } };
    const summaries: string[] = [];
    const summary = 'Pages and approval reviewed.';
    class Worker extends Script {
      override async invoke(...[input, options]: Parameters<BaseChatModel['invoke']>) {
        if (options?.metadata?.lc_source !== 'summarization') return super.invoke(input, options);
        summaries.push(BaseChatModel._convertInputToPromptValue(input).toChatMessages().map(m => m.text).join(''));
        if (summaries.length > failures) return new AIMessageChunk(summary);
        if (scenario === 'two errors') throw new Error('Summary unavailable');
        return new AIMessageChunk(scenario === 'empty' ? '' : { content: 'Partial', response_metadata: { finish_reason: 'length' } });
      }
    }
    const subagent = new Worker([
      ...pages.map(page => call('read_page', 'read-' + page, { page })), new AIMessage('Pages read.'),
      call('verify', 'verify'), new AIMessage('Verified.'), new AIMessage('Reported.'), new AIMessage('Closed.'),
    ]);
    const models = {
      answer: new Script([
        call('plan_request', 'entry', { goal: task.objective }),
        call('continue', 'next'), call('continue', 'report'), call('continue', 'last'),
      ]),
      act: new Script([
        call('update_plan', 'add', { add: [task] }), delegate('A'), new AIMessage('Ready.'),
        delegate('B'), new AIMessage('Checked.'), delegate('C'), new AIMessage('Done.'),
        delegate('D'), new AIMessage('Closed.'),
      ]),
      subagent,
    };
    const workerHeads = async () => {
      const heads = [];
      for await (const { config } of open().list(options)) {
        if (config.configurable?.checkpoint_ns?.startsWith('capability|worker-')) heads.push(config);
      }
      return heads;
    };
    const graph = (window = 12_000) => createOrchestratorGraph({
      models, checkpoint: open(), subagentContextWindowTokens: window, subagentGenerationReserveTokens: 2_000,
    });
    const input = (text: string) => buildOrchestratorRunInput([new HumanMessage(text)]);

    // A reads every page. Either B or C is the first delegation with a smaller window.
    await graph(100_000).invoke(input(task.objective), options);
    const pairs = readPairs(subagent.inputs.at(-1)!);
    assert.equal(pairs.length, pages.length);
    const [first] = await workerHeads();
    assert.ok(first?.configurable?.checkpoint_id);
    assert.equal(summaries.length, 0);

    await graph(failures ? 12_000 : 100_000).invoke(input('Verify.'), options);
    const pending = readPendingInterrupt(await graph().getState(options));
    assert.ok(pending);
    assert.deepEqual(effects, ['read-1', 'read-2', 'read-3']);
    const beforeApproval = subagent.inputs.at(-1)!;
    assert.equal(summaries.length, failures ? 1 : 0);
    assert.equal(beforeApproval.some(m => getAgentMessageMetadata(m).source === 'worker_history_gap'), !!failures);
    assert.deepEqual(readPairs(beforeApproval), failures ? [] : pairs);
    assert.equal(beforeApproval.filter(m => getAgentMessageMetadata(m).source === 'delegation_briefing').length, 1);
    await graph().invoke(buildReviewCommand(pending, {
      interruptId: pending.interruptId,
      value: { decisions: [{ reviewId: pending.payload.reviews[0].id, selectedOptionId: 'approve' }] },
    }), options);
    assert.equal(summaries.length, failures ? 1 : 0, 'approval must reuse the existing view');
    assert.deepEqual(subagent.inputs.at(-1)!.slice(0, beforeApproval.length).map(m => m.text), beforeApproval.map(m => m.text));

    await open().collectThreadGarbage(options.configurable.thread_id);
    await graph().invoke(input('Report.'), options);
    const afterReport = summaries.length;
    const output = await graph().invoke(input('Close.'), options);
    if (failures < 2) assert.equal(summaries.length, afterReport, 'reuse the successful summary');
    const executions = readCapabilityExecutions(output.messages);
    assert.equal(executions.length, 4);
    assert.equal(new Set(executions.map(e => e.execution.workItemId)).size, 1);
    assert.equal(new Set(executions.map(e => e.execution.delegationId)).size, 4);
    assert.deepEqual(effects, ['read-1', 'read-2', 'read-3', 'verify']);
    const retry = summaries.slice(failures).join('');
    const facts = ['Assignment A', ...pages.map(page => 'Private page ' + page), 'Assignment B', verified];
    if (failures === 2) facts.push('Assignment C', 'Reported.');
    let index = -1;
    for (const fact of facts) {
      assert.ok(retry.indexOf(fact) > index, fact);
      index = retry.indexOf(fact);
      assert.equal(retry.lastIndexOf(fact), index);
    }
    assert.ok(subagent.inputs.at(-1)!.some(m => m.text.includes(summary)));

    await open().collectThreadGarbage(options.configurable.thread_id);
    const original = (await open().getTuple(first))?.checkpoint.channel_values.messages;
    assert.ok(Array.isArray(original));
    assert.deepEqual(readPairs(original), pairs);
    assert.equal((await workerHeads()).length, 4, 'one Worker checkpoint per delegation, none for approval');
  });
}
