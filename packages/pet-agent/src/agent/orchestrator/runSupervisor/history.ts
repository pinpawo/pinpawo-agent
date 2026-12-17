import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { getAgentMessageLane, getAgentMessageRunId, queryAgentMessages } from '../../messages';
import { renderExecutionHistory } from '../executionHistory';
import { readCapabilityExecutionPairs } from '../executionMessages';
import { workItemId } from './controlContext';
import type { RunSupervisorInput } from './runner';

// Keep examples by complete run. A suffix of individual messages can leave
// a dispatch without the submission that made it legal.
const HISTORY_RUN_LIMIT = 4;

/** Closed control pairs only. Discovery receipts refer to run-local disclosure,
 * and rejected attempts or private model text are not examples to replay. */
export function previousSupervisorWork(messages: readonly BaseMessage[], currentRunId: string) {
  const runs = new Map<string, { controls: BaseMessage[]; plan: boolean; independent?: string; complete: boolean }>();
  const executions = new Map(readCapabilityExecutionPairs(messages)
    .map(pair => [pair.callMessage, pair.record] as const));
  for (const call of executions.keys()) {
    const runId = getAgentMessageRunId(call)!;
    if (runId !== currentRunId && !runs.has(runId)) runs.set(runId, { controls: [], plan: false, complete: true });
  }
  for (const [i, message] of messages.entries()) {
    if (!AIMessage.isInstance(message)) continue;
    const runId = getAgentMessageRunId(message);
    if (!runId) continue;
    const run = runs.get(runId);
    if (!run) continue;
    const record = executions.get(message);
    if (record) {
      if (record.kind !== 'executed') {
        run.complete = false;
      } else if (record.execution.independent) {
        if (run.independent !== record.execution.workItemId) run.complete = false;
        run.independent = undefined;
      } else if (!run.plan) {
        run.complete = false;
      }
      continue;
    }
    if (getAgentMessageLane(message) !== 'supervisor' || message.tool_calls?.length !== 1) continue;
    const [call] = message.tool_calls;
    const receipt = messages[i + 1];
    if (!call.id || !ToolMessage.isInstance(receipt) || getAgentMessageLane(receipt) !== 'supervisor'
      || getAgentMessageRunId(receipt) !== runId || receipt.tool_call_id !== call.id
      || receipt.name !== call.name || receipt.status === 'error') continue;
    if (call.name === 'submit_work' && call.args.source === 'independent') {
      run.independent = workItemId(runId, call.id);
    } else if (call.name === 'adjust_plan' || (call.name === 'submit_work' && call.args.source === 'plan')) {
      run.plan = true;
    } else if (call.name !== 'review_current') continue;
    run.controls.push(message, receipt);
  }
  const recent = [...runs].filter(([, run]) => run.complete && !run.independent).slice(-HISTORY_RUN_LIMIT);
  return {
    runIds: recent.map(([runId]) => runId),
    controls: new Set(recent.flatMap(([, run]) => run.controls)),
  };
}

export function supervisorModelHistory(input: RunSupervisorInput) {
  let query = queryAgentMessages(input.messages).main().supervisor(input.runId);
  const native = new Set([input.runId]);
  if (input.mode === 'entry') {
    const history = previousSupervisorWork(input.messages, input.runId);
    for (const runId of history.runIds) {
      query = query.supervisor(runId);
      native.add(runId);
    }
    const selected = query.select().messages.filter(message => getAgentMessageLane(message) !== 'supervisor'
      || getAgentMessageRunId(message) === input.runId || history.controls.has(message));
    return renderExecutionHistory(selected, native);
  }

  // At a boundary only current controls are live. Keep this run's submission
  // and delivery together. Continued plans also need their adopted evidence.
  const selected = query.select().messages;
  if (input.work === 'plan') {
    const items = new Set(input.state.plan.map(item => item.id));
    for (const { callMessage, record } of readCapabilityExecutionPairs(selected)) {
      if (record.kind === 'executed' && !record.execution.independent && items.has(record.execution.workItemId)) {
        native.add(getAgentMessageRunId(callMessage)!);
      }
    }
  }
  return renderExecutionHistory(selected, native);
}
