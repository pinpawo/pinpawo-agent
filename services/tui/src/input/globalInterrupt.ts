import type { AgentRunView } from '@pinpawo/agent-session';
import type { ApprovalState } from '../overlays/approvalModel';

export type GlobalInterruptAction =
  | 'cancel-review'
  | 'interrupt-run'
  | 'wait'
  | 'exit';

export function resolveGlobalInterruptAction(input: {
  approval: ApprovalState;
  activeRun: AgentRunView | null;
}): GlobalInterruptAction {
  if (input.approval.phase === 'ready' || input.approval.phase === 'error') return 'cancel-review';
  if (input.approval.phase === 'resolution-sent' && !input.activeRun) return 'wait';
  if (input.activeRun?.state === 'interrupting') return 'exit';
  return input.activeRun ? 'interrupt-run' : 'exit';
}
