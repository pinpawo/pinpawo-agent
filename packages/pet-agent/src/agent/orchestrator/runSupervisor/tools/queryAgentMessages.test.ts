import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { setAgentMessageDelegationScope, setAgentMessageMetadata, type DelegationMessageScope } from '../../../messages';
import { createCapabilityExecutionMessage } from '../../executionMessages';
import { recordWorkerView, withWorkerViews } from '../../messageViews/workerRecords';
import { createHistoryTools } from './queryAgentMessages';

const scope: DelegationMessageScope = { lane: 'capability:review', runId: 'run', delegationId: 'inspect' };

function history(current: BaseMessage[]) {
  const { runId, delegationId } = scope;
  const request = setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [
    { name: 'delegate_capability', id: 'dispatch', args: { item: 'one' } },
  ] }), { runId, source: 'supervisor' });
  const receipt = createCapabilityExecutionMessage({
    callId: 'dispatch', metadata: { runId },
    execution: { workItemId: 'one', delegationId, capability: 'review', task: 'Review', briefing: '' },
    result: { status: 'returned', delivery: { id: 'delivery', task: 'Review', text: 'Done.', scope } },
  });
  return withWorkerViews(() => {
    recordWorkerView({ scope, messages: current.map(m => setAgentMessageDelegationScope(m, scope)) });
    const { queryAgentMessages } = createHistoryTools({ runId, messages: [request, receipt] });
    assert.ok(queryAgentMessages);
    return queryAgentMessages;
  });
}

const inspect = (file: string, id: string) => ({ name: 'inspect', args: { file }, id });
const body = (file: string, id: string) => new ToolMessage({ name: 'inspect', tool_call_id: id, content: file });

test('history pairs repeated call IDs within each Worker turn, even with reversed parallel returns', async () => {
  const query = history([
    new AIMessage({ content: '', tool_calls: [inspect('A', '1'), inspect('B', '2')] }),
    body('B', '2'), body('A', '1'),
    new AIMessage({ content: '', tool_calls: [inspect('C', '1')] }), body('C', '1'),
  ]);
  const { tool_records } = JSON.parse(await query.invoke({ detail: 'full' }));
  assert.deepEqual(tool_records, [{ scope, period: 'current', pairs: [
    { tool: 'inspect', args: { file: 'A' }, output: 'A', call_id: '1' },
    { tool: 'inspect', args: { file: 'B' }, output: 'B', call_id: '2' },
    { tool: 'inspect', args: { file: 'C' }, output: 'C', call_id: '1' },
  ] }]);
});

test('history excludes an incomplete batch even if the missing ID returns in a later turn', async () => {
  const query = history([
    new AIMessage({ content: '', tool_calls: [inspect('A', '1'), inspect('B', '2')] }), body('A', '1'),
    new AIMessage({ content: '', tool_calls: [inspect('C', '2')] }), body('C', '2'),
  ]);
  assert.deepEqual(JSON.parse(await query.invoke({})).tool_records, [{ scope, period: 'current', pairs: [
    { tool: 'inspect', args: { file: 'C' }, output: 'C' },
  ] }]);
  assert.deepEqual(JSON.parse(await query.invoke({ delegation_id: 'other' })).tool_records, []);
});

test('compact lookup bounds long results and full lookup still omits private artifacts', async () => {
  const text = 'start' + 'a'.repeat(600) + 'middle' + 'b'.repeat(600) + 'end';
  const query = history([
    new AIMessage({ content: 'internal note', tool_calls: [inspect('A', '1')] }),
    new ToolMessage({ name: 'inspect', tool_call_id: '1', content: text, artifact: { secret: true } }),
  ]);
  const compact = JSON.parse(await query.invoke({})).tool_records[0].pairs[0];
  assert.ok(compact.output.startsWith('start') && compact.output.endsWith('end') && !compact.output.includes('middle'));
  const full = JSON.parse(await query.invoke({ detail: 'full', delegation_id: 'inspect' }));
  assert.deepEqual(full.tool_records[0].pairs, [{ tool: 'inspect', args: { file: 'A' }, call_id: '1', output: text }]);
});

test('lookup includes a provider call with invalid arguments and its actual error receipt', async () => {
  const args = '{"file":';
  const query = history([
    new AIMessage({ content: '', tool_calls: [],
      additional_kwargs: { tool_calls: [{ id: 'bad', type: 'function', function: { name: 'inspect', arguments: args } }] },
      invalid_tool_calls: [{ id: 'bad', name: 'inspect', args, type: 'invalid_tool_call', error: 'Invalid JSON' }],
    }),
    new ToolMessage({ tool_call_id: 'bad', status: 'error', content: 'Invalid JSON' }),
  ]);
  assert.deepEqual(JSON.parse(await query.invoke({})).tool_records, [{ scope, period: 'current', pairs: [
    { tool: 'inspect', args, status: 'error', output: 'Invalid JSON' },
  ] }]);
});
