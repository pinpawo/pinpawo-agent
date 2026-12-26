import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import {
  queryAgentMessages, setAgentMessageMetadata, type DelegationMessageScope,
} from '../../../messages';
import { createWorkQueue } from '../../../workQueue/queue';
import { createCapabilityExecutionMessage } from '../../executionMessages';
import { evidenceMessages, workerProgress } from '../../messageViews/workerProgress';
import { createHistoryTools } from './queryAgentMessages';

const scope: DelegationMessageScope = { lane: 'capability:review', runId: 'run', delegationId: 'inspect' };
const inspect = (file: string, id: string) => ({ name: 'inspect', args: { file }, id });
const body = (file: string, id: string) => new ToolMessage({ name: 'inspect', tool_call_id: id, content: file });

function history(current: BaseMessage[]) {
  const { runId, delegationId } = scope;
  const queue = createWorkQueue('work');
  const [item] = queue.apply({ add: [{ capability: 'review', objective: 'Review' }] });
  const request = setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [
    { name: 'delegate_capability', id: 'dispatch', args: { item: item.id } },
  ] }), { runId, source: 'supervisor' });
  const execution = { workItemId: item.id, delegationId, capability: item.capability, task: item.objective, briefing: '' };
  const receipt = createCapabilityExecutionMessage({
    callId: 'dispatch', metadata: { runId }, execution,
    result: { status: 'returned', delivery: { id: 'delivery', task: 'Review', text: 'Done.', scope } },
  });
  const rows = current.map(m => setAgentMessageMetadata(m, { ...scope, owner: 'owner' }));
  const worker_progress = workerProgress(rows, scope, 'owner');
  const published = evidenceMessages(execution, 'owner', { scope, worker_progress });
  const input = { runId, workerOwner: 'owner', messages: [request, receipt, ...published],
    catalog: { capabilityNames: ['review'], entries: [], registryDigest: 'registry' } };
  const { queryAgentMessages: query } = createHistoryTools(input, queue);
  assert.ok(query);
  return { query, input, queue, item, published };
}

test('progress keeps same-batch order with reversed returns and later re-use of a call ID', async () => {
  const { query } = history([
    new AIMessage({ content: 'Parallel', tool_calls: [inspect('A', '1'), inspect('B', '2')] }),
    body('B', '2'), body('A', '1'),
    new AIMessage({ content: 'Next', tool_calls: [inspect('C', '1')] }), body('C', '1'),
  ]);
  const { tool_records } = JSON.parse(await query.invoke({ detail: 'full' }));
  assert.deepEqual(tool_records, [{ scope, period: 'current', worker_progress: [
    { message: { type: 'ai', content: 'Parallel', tool_calls: [inspect('A', '1'), inspect('B', '2')] }, results: [
      { type: 'tool', name: 'inspect', tool_call_id: '2', content: 'B' },
      { type: 'tool', name: 'inspect', tool_call_id: '1', content: 'A' },
    ] },
    { message: { type: 'ai', content: 'Next', tool_calls: [inspect('C', '1')] }, results: [
      { type: 'tool', name: 'inspect', tool_call_id: '1', content: 'C' },
    ] },
  ] }]);
});

test('an incomplete batch cannot borrow a later receipt, and no note means no preceding or final call', async () => {
  const { query } = history([
    new AIMessage({ content: 'Partial', tool_calls: [inspect('A', '1'), inspect('B', '2')] }), body('A', '1'),
    new AIMessage({ content: ' ', tool_calls: [inspect('B', '2')] }), body('B', '2'),
    new AIMessage({ content: 'Here', tool_calls: [inspect('C', '2')] }), body('C', '2'),
    new AIMessage({ content: '', tool_calls: [inspect('D', '3')] }), body('D', '3'),
    new AIMessage('Delivered'),
  ]);
  assert.deepEqual(JSON.parse(await query.invoke({})).tool_records[0].worker_progress, [
    { message: { type: 'ai', content: 'Here', tool_calls: [inspect('C', '2')] }, results: [
      { type: 'tool', name: 'inspect', tool_call_id: '2', content: 'C' },
    ] },
  ]);
  assert.deepEqual(JSON.parse(await query.invoke({ delegation_id: 'other' })).tool_records, []);
});

test('compact bounds long results and full still omits private reasoning and artifacts', async () => {
  const text = 'start' + 'a'.repeat(600) + 'middle' + 'b'.repeat(600) + 'end';
  const { query, published } = history([
    new AIMessage({ content: 'Checking', tool_calls: [inspect('A', '1')], additional_kwargs: { reasoning_content: 'secret' } }),
    new ToolMessage({ name: 'inspect', tool_call_id: '1', content: text, artifact: { secret: true } }),
  ]);
  assert.ok(!JSON.stringify(published).includes('secret'));
  const compact = JSON.parse(await query.invoke({})).tool_records[0].worker_progress[0].results[0].content;
  assert.ok(compact.startsWith('start') && compact.endsWith('end') && !compact.includes('middle'));
  const full = JSON.parse(await query.invoke({ detail: 'full', delegation_id: 'inspect' }));
  assert.equal(full.tool_records[0].worker_progress[0].results[0].content, text);
});

test('lookup includes a provider call with invalid arguments and its actual error receipt', async () => {
  const args = '{"file":';
  const { query } = history([
    new AIMessage({ content: 'Checking', tool_calls: [],
      additional_kwargs: { tool_calls: [{ id: 'bad', type: 'function', function: { name: 'inspect', arguments: args } }] },
      invalid_tool_calls: [{ id: 'bad', name: 'inspect', args, type: 'invalid_tool_call', error: 'Invalid JSON' }],
    }),
    new ToolMessage({ tool_call_id: 'bad', status: 'error', content: 'Invalid JSON' }),
  ]);
  assert.deepEqual(JSON.parse(await query.invoke({})).tool_records[0].worker_progress, [
    { message: { type: 'ai', content: 'Checking', tool_calls: [{ name: 'inspect', args, id: 'bad' }] }, results: [
      { type: 'tool', tool_call_id: 'bad', status: 'error', content: 'Invalid JSON' },
    ] },
  ]);
});

test('publication is opt-in and the bound lookup follows edits to the current work queue', async () => {
  const { input, queue, item, query, published } = history([
    new AIMessage({ content: 'Checking', tool_calls: [inspect('A', '1')] }), body('A', '1'),
  ]);
  const selection = queryAgentMessages(published).main().goals('all').supervisor(scope.runId).select();
  assert.deepEqual(selection.messages, []);
  assert.equal(selection.diagnostics.excluded[0].reason, 'evidence_not_selected');
  assert.deepEqual(createHistoryTools({ ...input, workerOwner: undefined }, queue), {});
  assert.deepEqual(createHistoryTools({ ...input, catalog: { ...input.catalog, capabilityNames: [] } }, queue), {});
  queue.apply({ update: [{ id: item.id, objective: 'New task' }] });
  assert.deepEqual(JSON.parse(await query.invoke({})).tool_records, []);
});

test('exclude other delegations, synthetic notices and mismatched receipts', () => {
  const call = () => new AIMessage({ content: 'Checking', tool_calls: [inspect('A', '1')] });
  const rows = [setAgentMessageMetadata(call(), { synthetic: true }), body('A', '1'),
    call(), setAgentMessageMetadata(body('A', '1'), { runtimeNotice: 'subagent_budget' }),
    call(), new ToolMessage({ name: 'other', content: 'Wrong', tool_call_id: '1' }),
  ].map(m => setAgentMessageMetadata(m, { ...scope, owner: 'owner' }));
  rows.push(...[call(), body('A', '1')].map(m => setAgentMessageMetadata(m, { ...scope, owner: 'owner', delegationId: 'old' })));
  assert.deepEqual(workerProgress(rows, scope, 'owner'), []);
});
