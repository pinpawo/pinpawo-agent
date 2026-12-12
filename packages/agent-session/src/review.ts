import { parseHumanReviewRequest } from '@pinpawo/agent-contracts';
import type {
  HumanReviewOption,
  HumanReviewOptionInput,
  HumanReviewRequest,
  HumanReviewResponse,
  HumanReviewView,
} from '@pinpawo/agent-contracts';

export type {
  HumanReviewRequest,
  HumanReviewResponse,
  OperationBlock,
  OperationSummary,
  ReceivedOperationBlock,
  OperationBlockRenderers,
  ReceivedOperationSummary,
} from '@pinpawo/agent-contracts';
/** The default rendering clients fall back to for block kinds they do not render. */
export {
  isKnownOperationBlock,
  operationBlockToText,
  operationSummaryToText,
  renderOperationBlock,
} from '@pinpawo/agent-contracts';

/** Latest review execution on the addressed Session, not the HTTP acceptance response. */
export type ReviewDispatchReceipt = {
  /** The actual answer Dispatch, absent for standalone interactive execution. */
  dispatchId?: string;
  requestId: string;
  interruptId: string;
  /** consumed means the original pause is gone, not that the tool or turn succeeded. */
  status: 'admitted' | 'retryable' | 'unknown' | 'consumed';
};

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

export type ReviewSpec = HumanReviewRequest;
export type ReviewOption = HumanReviewOption;
export type ReviewOptionInput = HumanReviewOptionInput;
export type ReviewResponse = HumanReviewResponse;
export type ReviewView = HumanReviewView;

export type HumanReviewInterruptProjection = {
  kind: 'human_review';
  interactions: HumanReviewRequest[];
};

export type InterruptPayloadProjection = HumanReviewInterruptProjection;

/**
 * Every pending interrupt carries its id, whatever the kind. Interfaces
 * render by `payload.kind` and resume by `interruptId`; nothing else needs to
 * tell the kinds apart.
 */
export type PendingInterruptProjection = {
  interruptId: string;
  payload: InterruptPayloadProjection;
};

export type HumanReviewPendingInterruptProjection = PendingInterruptProjection & {
  payload: HumanReviewInterruptProjection;
};

export function readHumanReviewPendingInterrupt(
  value: PendingInterruptProjection | null,
): HumanReviewPendingInterruptProjection | null {
  return value?.payload.kind === 'human_review'
    ? value as HumanReviewPendingInterruptProjection
    : null;
}

/** Validate the existing public projection without accepting runtime decisions/effects. */
export function parsePendingInterruptProjection(value: unknown): PendingInterruptProjection | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const pending = value as Record<string, unknown>;
  if (Object.keys(pending).some(key => !['interruptId', 'payload'].includes(key))
    || typeof pending.interruptId !== 'string' || !pending.interruptId.trim()) return null;
  if (!pending.payload || typeof pending.payload !== 'object' || Array.isArray(pending.payload)) return null;
  const payload = pending.payload as Record<string, unknown>;
  if (payload.kind !== 'human_review' || Object.keys(payload).some(key => !['kind', 'interactions'].includes(key))
    || !Array.isArray(payload.interactions) || !payload.interactions.length) return null;
  const interactions = payload.interactions.map(parseHumanReviewRequest);
  if (interactions.some(item => item === null)) return null;
  return { interruptId: pending.interruptId, payload: { kind: 'human_review', interactions: interactions as HumanReviewRequest[] } };
}
