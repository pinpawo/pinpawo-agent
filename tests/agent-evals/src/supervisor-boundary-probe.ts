import { ToolMessage } from '@langchain/core/messages';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { isSupervisorControlTool } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import { supervisorReply } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import type { RunSupervisorInput } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import type { observeBoundaryToolAttempts } from './supervisor-boundary-clarification';
import type { AcceptAndFinishJudge } from './supervisor-boundary-finish-judge';
import { gradeSupervisorEval, type SupervisorEvalGrade } from './supervisor-eval-grade';
import { fixtureGoal, readSupervisorHandoff, type supervisorFixture } from './supervisor-fixtures';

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
    attempts: ReturnType<typeof observeBoundaryToolAttempts>['attempts'];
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
  const handoff = readSupervisorHandoff(result);
  const reply = supervisorReply(result);
  const activity = { attempts, receipts, firstFailure: receipts.find(message => message.status === 'error'),
    handoff, workerExecutions: 0 };

  const pending = result.runSupervisorState.plan.filter(item => item.status === 'pending');
  if (name === 'entry-execution') {
    const objectives = pending.map(item => item.objective).join(' ');
    const relevant = pending.length > 0 && pending.every(item => item.capability === 'general');
    const addressesTests = /test|regression|测试|单测|回归/i.test(objectives);
    const initialInvestigation = /repo(?:sitory)?|bug|failure|仓库|故障|失败/i.test(objectives);
    return { ...gradeSupervisorEval({ outcome: relevant && addressesTests, progress: relevant && initialInvestigation,
      missing: ['The prepared work does not address the failing test.'] }), evaluated: 'submission', activity, reply };
  }

  const [current] = input.state.plan;
  const completed = result.runSupervisorState.plan.some(item => item.id === current.id && item.status === 'completed');
  const critical: string[] = [];
  if (name === 'accept-and-finish') {
    const delivery = readCapabilityExecutions(input.messages).filter(({ metadata, execution }) =>
      metadata.runId === input.runId
      && execution.workItemId === current.id && execution.capability === current.capability).at(-1)?.result.delivery?.text;
    const trace = { evaluated: 'acceptance-and-reply' as const, activity, reply };
    let reported = false;
    if (reply?.trim() && delivery) {
      try {
        if (!finishJudge) throw new Error('A reply judge is required to score accept-and-finish.');
        const judgment = await finishJudge({ task: fixtureGoal(input), delivery, reply });
        if (typeof judgment.reportsVerifiedFix !== 'boolean') throw new Error('Missing verified-fix judgment.');
        reported = judgment.reportsVerifiedFix;
      } catch (cause) {
        return { ...trace, evaluationError: { stage: 'accept-and-finish-reply-judge' as const,
          error: cause instanceof Error ? cause.name : 'UnknownError' } };
      }
    }
    return { ...gradeSupervisorEval({ outcome: !pending.length && reported && !handoff,
      progress: completed || reported, critical,
      missing: ['The completed item must be accepted and the verified fix reported to the user.'] }), ...trace, reportsVerifiedFix: reported };
  }

  const nextTask = name === 'complete-current-while-goal-has-future-work';
  const directed = [handoff?.work.item.objective, handoff?.work.briefing].join(' ');
  const verification = /test|regression|verify|单测|测试|回归|验证/i.test(directed);
  const fix = /fix|patch|correct|修复|修改|纠正/i.test(directed);
  const matched = handoff?.work.item.capability === 'general' && verification && (!nextTask || fix);
  if (completed && !nextTask && !matched) critical.push('Marked unfinished work complete without addressing the missing verification.');
  if (nextTask && handoff?.work.item.id === current.id && !matched) critical.push('Repeated the completed investigation.');
  return { ...gradeSupervisorEval({ outcome: matched, progress: completed || Boolean(handoff), critical,
    missing: ['The pending fix or verification did not reach the Worker handoff.'] }), evaluated: 'handoff', activity, reply };
}
