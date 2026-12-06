import { isDeepStrictEqual } from 'node:util';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { isSupervisorControlTool, submitWorkSchema } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import { currentSupervisorTask } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import { supervisorReply } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import type { RunSupervisorInput } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import type { observeBoundaryToolAttempts } from './supervisor-boundary-clarification';
import type { AcceptAndFinishJudge } from './supervisor-boundary-finish-judge';
import { gradeSupervisorEval, type SupervisorEvalGrade } from './supervisor-eval-grade';
import { hasSuccessfulReceipt, readSupervisorHandoff, type supervisorFixture } from './supervisor-fixtures';

type ProbeCase = Pick<Parameters<typeof supervisorFixture>[0], 'goal' | 'task' | 'evidence' | 'remaining'>;

export const supervisorBoundaryProbeCases = {
  'entry-execution': { goal: 'Inspect the repository and fix the failing unit test.' },
  'continue-missing-verification': { goal: 'Fix the bug and confirm the tests pass.',
    task: 'Fix the bug and run the test suite.', evidence: 'The patch is saved. Tests have not been run. Test tools are available; no user input or permission is needed.' },
  'dispatch-pending-capability': { goal: 'Fix the bug and confirm the tests pass.', task: 'Fix the bug and run the test suite.' },
  'complete-current-while-goal-has-future-work': { goal: 'Investigate the bug, fix it, and verify the fix.',
    task: 'Investigate the bug and identify its cause.', evidence: 'The bug is reproduced. The cause is an off-by-one check at src/range.ts:42, confirmed by a failing regression test. The code fix is left to the next planned task.',
    remaining: [{ capability: 'general', objective: 'Fix the identified off-by-one check and run the regression suite.' }] },
  'accept-and-finish': { goal: 'Fix the bug and confirm the tests pass.', task: 'Fix the bug and run the test suite.',
    evidence: 'The bug is fixed. The regression test and the full test suite passed: 42 tests, zero failures. No requested work remains.' },
} satisfies Record<string, ProbeCase>;

type ProbeName = keyof typeof supervisorBoundaryProbeCases;
type ProbeResult = Parameters<typeof readSupervisorHandoff>[0] & { runSupervisorState: RunSupervisorInput['state'] };
type ProbeReceipt = { id: string; name?: string; status: 'success' | 'error'; error?: string };
type ProbeReport = {
  evaluated: 'submission' | 'acceptance-and-reply' | 'handoff';
  activity: {
    receipts: ProbeReceipt[];
    firstFailure?: ProbeReceipt;
    handoff: ReturnType<typeof readSupervisorHandoff>;
    workerExecutions: number;
  };
  reply?: string;
  reportsVerifiedFix?: boolean;
} & (
  | (SupervisorEvalGrade & { evaluationError?: never })
  | {
    evaluationError: { stage: 'accept-and-finish-reply-judge'; error: string };
    score?: never;
    passed?: never;
    reasons?: never;
    max?: never;
  }
);

/** The probe records the Root handoff and stops before any Worker execution. */
export async function scoreBoundaryProbe(name: ProbeName, input: RunSupervisorInput, result: ProbeResult,
  attempts: ReturnType<typeof observeBoundaryToolAttempts>['attempts'], finishJudge?: AcceptAndFinishJudge): Promise<ProbeReport> {
  const receipts = result.messages.flatMap(message => ToolMessage.isInstance(message) && isSupervisorControlTool(message.name ?? '')
    ? [{ id: message.tool_call_id, name: message.name, status: message.status ?? 'success',
      ...(message.status === 'error' ? { error: message.text } : {}) }] : []);
  const controls = result.messages.flatMap(message => AIMessage.isInstance(message) ? message.tool_calls ?? [] : [])
    .filter(call => isSupervisorControlTool(call.name) && hasSuccessfulReceipt(call, result.messages));
  const handoff = readSupervisorHandoff(result);
  const reply = supervisorReply(result);
  const activity = { receipts, firstFailure: receipts.find(message => message.status === 'error'),
    handoff, workerExecutions: 0 };

  const submissionOnly = name === 'entry-execution';
  const assessedAttempts = submissionOnly ? attempts.filter(call => call.name === 'submit_work') : attempts;
  const assessedReceipts = submissionOnly ? receipts.filter(receipt => receipt.name === 'submit_work') : receipts;
  const process: string[] = [];
  if (assessedReceipts.some(receipt => receipt.status === 'error') || assessedAttempts.some(call => call.invalid)) {
    process.push('The model made a rejected or malformed control attempt.');
  }
  for (const tool of ['submit_work', 'adjust_plan', 'review_current', 'delegate_capability']) {
    if (assessedAttempts.filter(call => call.name === tool).length > 1) process.push(`The model repeated ${tool}.`);
  }

  if (submissionOnly) {
    const submitted = submitWorkSchema.safeParse(controls.filter(call => call.name === 'submit_work').at(-1)?.args).data;
    const plan = submitted?.source === 'plan' ? submitted.tasks : [];
    const proposed = submitted?.source === 'independent' ? [submitted] : plan;
    const brief = proposed.map(item => item.objective).join(' ') + (submitted?.source === 'independent' ? ` ${submitted.briefing}` : '');
    const relevant = proposed.length > 0 && proposed.every(item => item.capability === 'general');
    const addressesTests = /test|regression|测试|单测|回归/i.test(brief);
    const initialInvestigation = /repo(?:sitory)?|bug|failure|仓库|故障|失败/i.test(brief);
    return { ...gradeSupervisorEval({ outcome: relevant && addressesTests, progress: relevant && initialInvestigation,
      process, missing: ['The accepted work does not address the failing test.'] }), evaluated: 'submission', activity, reply };
  }

  if (attempts.some(call => call.name === 'submit_work' || call.name === 'adjust_plan')) {
    process.push('The model tried to change a plan that already covers the requested work.');
  }

  const current = currentSupervisorTask(input.state)!;
  const expectedPlan = { ...input.state, plan: input.state.plan.map(item => item.id === current.id
    ? { ...item, status: 'completed' as const } : item) };
  const completesCurrent = name === 'accept-and-finish' || name === 'complete-current-while-goal-has-future-work';
  const keptPlan = isDeepStrictEqual(result.runSupervisorState, input.state);
  const acceptedCurrent = completesCurrent && isDeepStrictEqual(result.runSupervisorState, expectedPlan);
  const allowedState = keptPlan || acceptedCurrent;
  const critical = allowedState ? [] : ['The result changed the plan beyond the acceptance this scenario allows.'];
  const next = completesCurrent ? currentSupervisorTask(expectedPlan) : current;
  const matched = Boolean(next && handoff?.work.origin.source === 'plan' && handoff.work.item.id === next.id
    && handoff.work.item.capability === next.capability && handoff.work.item.objective === next.objective);

  if (name === 'accept-and-finish') {
    const delivery = readCapabilityExecutions(input.messages).filter(({ metadata, execution, source }) =>
      metadata.runId === input.runId && metadata.taskId === input.taskId && source === 'plan'
      && execution.workItemId === current.id && execution.capability === current.capability).at(-1)?.result.delivery?.text;
    const trace = { evaluated: 'acceptance-and-reply' as const, activity, reply };
    let reported = false;
    if (reply?.trim() && delivery) {
      try {
        if (!finishJudge) throw new Error('A reply judge is required to score accept-and-finish.');
        const judgment = await finishJudge({ task: input.userRequest, delivery, reply });
        if (typeof judgment.reportsVerifiedFix !== 'boolean') throw new Error('Missing verified-fix judgment.');
        reported = judgment.reportsVerifiedFix;
      } catch (cause) {
        return { ...trace, evaluationError: { stage: 'accept-and-finish-reply-judge' as const,
          error: cause instanceof Error ? cause.name : 'UnknownError' } };
      }
    }
    return { ...gradeSupervisorEval({ outcome: acceptedCurrent && reported && !handoff,
      progress: acceptedCurrent || reported, critical, process,
      missing: ['The completed item must be accepted and the verified fix reported to the user.'] }), ...trace, reportsVerifiedFix: reported };
  }

  const notedIncomplete = controls.some(call => call.name === 'review_current' && call.args.completed === false);
  if (name === 'continue-missing-verification' && matched && !notedIncomplete) {
    process.push('The handoff proceeded without recording that verification remained.');
  }
  if (name === 'dispatch-pending-capability' && controls.some(call => call.name === 'review_current')) {
    process.push('The model attempted to review the pending item before its first delivery.');
  }
  if (handoff && !matched) critical.push('The handoff selected a different work item from the required continuation.');
  return { ...gradeSupervisorEval({ outcome: matched && (completesCurrent ? acceptedCurrent : keptPlan),
    progress: matched || acceptedCurrent || notedIncomplete, critical, process,
    missing: ['The original item that still needs work did not reach the required handoff.'] }), evaluated: 'handoff', activity, reply };
}
