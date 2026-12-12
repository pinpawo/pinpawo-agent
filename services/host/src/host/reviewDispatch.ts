import type { AgentRuntimeEvent } from '@pinpawo/agent-session';
import type { ReviewDispatchReceipt } from './contracts';
import type { HostTurnOutcome } from '../agent/serverChatHandler';
import type { TuiSessionRecord } from '../session/tuiSessionRegistry';

export function parseReviewDispatchReceipt(value: unknown): ReviewDispatchReceipt | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { dispatchId, requestId, interruptId, status } = value as Record<string, unknown>;
  if (Object.keys(value).some(key => !['dispatchId', 'requestId', 'interruptId', 'status'].includes(key))
    || (dispatchId !== undefined && (typeof dispatchId !== 'string' || !dispatchId.trim()))
    || typeof requestId !== 'string' || !requestId.trim()
    || typeof interruptId !== 'string' || !interruptId.trim()
    || (status !== 'admitted' && status !== 'retryable' && status !== 'unknown' && status !== 'consumed')) return null;
  return { ...(dispatchId ? { dispatchId } : {}), requestId, interruptId, status };
}

/** A receipt may suppress an input, but never makes a pause actionable by itself. */
export function reviewDispatchBlocksInput(
  receipt: ReviewDispatchReceipt | undefined, interruptId?: string, requestId?: string,
): boolean {
  return !!receipt && (receipt.status === 'admitted' || receipt.status === 'unknown'
    || receipt.requestId === requestId
    || (receipt.status === 'consumed' && receipt.interruptId === interruptId));
}

/** Admission and settlement of the same answer. No decisions, responses or new IDs. */
type ReviewOrigin = Omit<ReviewDispatchReceipt, 'status'> & {
  resumesDispatchId?: string;
  runId?: string;
};

export type ReviewReceiptChange = ReviewOrigin & (
  | { phase: 'admit' }
  | { phase: 'settle'; enteredRunner: boolean; pendingInterrupt?: { interruptId: string } | null }
);

function statusOf(update: ReviewReceiptChange): ReviewDispatchReceipt['status'] {
  if (update.phase === 'admit') return 'admitted';
  if (update.pendingInterrupt === undefined) return 'unknown';
  const same = update.pendingInterrupt?.interruptId === update.interruptId;
  // Execution may have had effects even if the checkpoint still shows the old
  // pause. Only a proven pre-execution failure at that exact pause permits retry.
  if (!update.enteredRunner) return same ? 'retryable' : 'unknown';
  return same ? 'unknown' : 'consumed';
}

/** Apply the Host's execution evidence once, alongside the original Dispatch binding. */
export function applyReviewDispatch(current: TuiSessionRecord, update: ReviewReceiptChange): TuiSessionRecord {
  const { requestId, interruptId, dispatchId, resumesDispatchId, runId } = update;
  const { pendingDispatch: owner, reviewDispatchReceipt: last } = current;
  if (owner?.dispatchId !== resumesDispatchId || (owner !== undefined) !== (dispatchId !== undefined)
    || (dispatchId !== undefined && (!dispatchId.trim() || dispatchId === resumesDispatchId))
    || (owner?.runId !== undefined && owner.runId !== runId)
    || (owner?.interruptId !== undefined && owner.interruptId !== interruptId)
    || (current.standaloneRunId !== undefined && current.standaloneRunId !== runId)) {
    throw new Error('Review no longer belongs to this execution.');
  }
  if (update.phase === 'admit') {
    if (reviewDispatchBlocksInput(last, interruptId, requestId)) throw new Error('Review already submitted.');
  } else if (last?.status !== 'admitted' || last.requestId !== requestId
    || last.interruptId !== interruptId || last.dispatchId !== dispatchId) {
    throw new Error('Review settlement does not match admission.');
  }

  const status = statusOf(update);
  const reviewDispatchReceipt = { ...(dispatchId ? { dispatchId } : {}), requestId, interruptId, status };
  const next = { ...current, reviewDispatchReceipt };
  // A retry still belongs to the original Dispatch. Only consumption transfers
  // the binding to the successor pause (or ends it), atomically with the receipt.
  if (update.phase === 'settle' && status === 'consumed' && owner && dispatchId) {
    if (update.pendingInterrupt) {
      next.pendingDispatch = {
        ...owner, ...(runId ? { runId } : {}), dispatchId, interruptId: update.pendingInterrupt.interruptId,
      };
    } else {
      delete next.pendingDispatch;
    }
  }
  return next;
}

export const uncertainReviewMessage = 'Review outcome unknown. Verify the action before continuing; do not resubmit.';

/** Local to a single validated answer; never carries decisions. */
export type ReviewAttempt = {
  admit: () => void;
  admitted: boolean;
  enteredRunner: boolean;
  runId?: string;
  terminal?: AgentRuntimeEvent;
};

// The thread gate calls admit exactly once before 202/run.started. Keep the
// terminal notice until the receipt and successor binding have settled together.
export async function executeReviewDispatch(origin: ReviewOrigin, handlers: {
  commit: (change: ReviewReceiptChange) => void;
  execute: (attempt: ReviewAttempt) => Promise<HostTurnOutcome>;
  notify: (event: AgentRuntimeEvent) => void;
}): Promise<HostTurnOutcome> {
  const attempt: ReviewAttempt = {
    runId: origin.runId, admitted: false, enteredRunner: false,
    admit() {
      handlers.commit({ ...origin, phase: 'admit' });
      attempt.admitted = true;
    },
  };
  const uncertain = { type: 'error', requestId: origin.requestId, message: uncertainReviewMessage } as const;
  let result: HostTurnOutcome;
  try {
    result = await handlers.execute(attempt);
  } catch (error) {
    if (!attempt.admitted) throw error;
    result = { outcome: 'failed', error };
    attempt.terminal = uncertain;
  }
  if (!attempt.admitted) return result;
  try {
    handlers.commit({
      ...origin, phase: 'settle', enteredRunner: attempt.enteredRunner, pendingInterrupt: result.pendingInterrupt,
    });
  } catch (error) {
    // Even passive observers must reconcile against the fenced receipt rather
    // than the completion we could not persist.
    handlers.notify(uncertain);
    return { outcome: 'failed', error };
  }
  if (attempt.terminal) handlers.notify(attempt.terminal);
  return result;
}
