import type { ReviewSettlement } from '../agent/serverChatHandler';
import { atomicWriteFile } from '../atomicFile';
import { readTuiSessionFile, type TuiSessionRecord, type TuiSessionState } from '../session/tuiSessionRegistry';
import { PetSessionReviewRefusedError, type ReviewDispatchReceipt } from './contracts';
import { snapshotInvocationContext, type InvocationInputContext } from './invocationSystemContext';
import { copyPetInvocationScope, type PetInvocationScope } from './petInvocationContext';

export type DispatchAttribution = InvocationInputContext & {
  dispatchId: string;
  request: string;
  scope?: PetInvocationScope;
  sourceMessageId?: string;
};

type Binding = { runId: string; interactive: true; dispatch?: never; legacyInterruptId?: never } | {
  runId?: string;
  dispatch: DispatchAttribution;
  /** Only imported records may need an exact pause to identify their first run. */
  legacyInterruptId?: string;
};

type ReviewRecord = {
  threadId: string;
  binding?: Binding;
  receipt?: ReviewDispatchReceipt;
};

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid resident review record.');
  return value as Record<string, unknown>;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid resident review identity.');
  return value;
}

function readDispatch(value: unknown): DispatchAttribution {
  const raw = record(value);
  if (typeof raw.request !== 'string') throw new Error('Invalid original Dispatch request.');
  const scope = raw.scope === undefined ? undefined : copyPetInvocationScope(raw.scope as PetInvocationScope);
  if (raw.sourceMessageId !== undefined && scope?.namespace !== 'channel') throw new Error('Invalid Dispatch source.');
  return {
    dispatchId: id(raw.dispatchId), request: raw.request,
    ...(scope ? { scope } : {}),
    ...(raw.sourceMessageId !== undefined ? { sourceMessageId: id(raw.sourceMessageId) } : {}),
    ...snapshotInvocationContext({
      ...(raw.systemPromptSections !== undefined ? { systemPromptSections: raw.systemPromptSections } : {}),
      ...(raw.hint !== undefined ? { hint: raw.hint } : {}),
    }),
  };
}

function readReceipt(value: unknown): ReviewDispatchReceipt {
  const raw = record(value);
  const { dispatchId, requestId, interruptId, status } = raw;
  if (Object.keys(raw).some(key => !['dispatchId', 'requestId', 'interruptId', 'status'].includes(key))
    || (status !== 'admitted' && status !== 'retryable' && status !== 'unknown' && status !== 'consumed')) {
    throw new Error('Invalid resident review receipt.');
  }
  return {
    ...(dispatchId !== undefined ? { dispatchId: id(dispatchId) } : {}),
    requestId: id(requestId), interruptId: id(interruptId),
    // A new process has no evidence of how far the admitted answer got.
    status: status === 'admitted' ? 'unknown' : status,
  };
}

// One-way import. The next atomic replacement writes only the resident section.
function importLegacy(raw: Record<string, unknown>, threadId: string) {
  const { pendingDispatch, standaloneRunId, reviewSubmission, reviewDispatchReceipt } = raw;
  if ((pendingDispatch !== undefined && standaloneRunId !== undefined)
    || (reviewSubmission !== undefined && reviewDispatchReceipt !== undefined)) {
    throw new Error('Conflicting legacy review records.');
  }
  const receipt = reviewDispatchReceipt === undefined ? reviewSubmission : reviewDispatchReceipt;
  let binding;
  if (pendingDispatch !== undefined) {
    const owner = record(pendingDispatch);
    binding = {
      dispatch: owner,
      ...(owner.runId !== undefined ? { runId: id(owner.runId) } : {}),
      ...(owner.interruptId !== undefined ? { legacyInterruptId: id(owner.interruptId) } : {}),
    };
  } else if (standaloneRunId !== undefined) binding = { runId: id(standaloneRunId), interactive: true };
  if (binding || receipt !== undefined) return { threadId, binding, receipt };
}

/** The resident owns the file envelope. Session sees only its native state. */
export class ResidentReviewStore {
  readonly state: TuiSessionState;
  private readonly records: Record<string, ReviewRecord> = {};

  constructor(private readonly path: string) {
    const { state, raw } = readTuiSessionFile(path);
    this.state = state;
    if (raw === undefined) return;
    const file = record(raw);
    if (file.version !== state.version) throw new Error('Cannot verify resident Session version.');
    const stored = file.studioReviews === undefined ? {} : record(file.studioReviews);
    const sessions = record(file.sessions ?? {});
    for (const [sessionId, value] of Object.entries(sessions)) {
      const session = state.sessions[sessionId];
      if (!session) throw new Error('Cannot verify resident Session identity.');
      const legacy = importLegacy(record(value), session.threadId);
      if (legacy && file.studioReviews !== undefined) throw new Error('Conflicting resident review records.');
      if (legacy) stored[sessionId] = legacy;
    }
    for (const [sessionId, value] of Object.entries(stored)) {
      const { threadId, binding, receipt } = record(value);
      if (!state.sessions[sessionId] || threadId !== state.sessions[sessionId].threadId) {
        throw new Error('Resident review belongs to another thread.');
      }
      const restored: ReviewRecord = { threadId };
      if (binding !== undefined) {
        const owner = record(binding);
        const dispatch = owner.dispatch === undefined ? undefined : readDispatch(owner.dispatch);
        const legacyInterruptId = owner.legacyInterruptId === undefined ? undefined : id(owner.legacyInterruptId);
        const runId = owner.runId === undefined ? undefined : id(owner.runId);
        if (dispatch && owner.interactive === undefined && (runId || legacyInterruptId)) {
          restored.binding = { runId, dispatch, legacyInterruptId };
        } else if (!dispatch && owner.interactive === true && runId && !legacyInterruptId) {
          restored.binding = { runId, interactive: true };
        } else throw new Error('Invalid resident run binding.');
      }
      if (receipt !== undefined) restored.receipt = readReceipt(receipt);
      this.records[sessionId] = restored;
    }
  }

  save = () => {
    atomicWriteFile(this.path, JSON.stringify({ ...this.state, studioReviews: this.records }, null, 2));
  };

  read(sessionId: string): Readonly<ReviewRecord> | undefined {
    return this.records[sessionId];
  }

  blocksInput = (sessionId: string, interruptId?: string, requestId?: string) => {
    const receipt = this.records[sessionId]?.receipt;
    return !!receipt && (receipt.status === 'admitted' || receipt.status === 'unknown'
      || receipt.requestId === requestId
      || (receipt.status === 'consumed' && receipt.interruptId === interruptId));
  };

  private write(sessionId: string, next: ReviewRecord) {
    const previous = this.records[sessionId];
    this.records[sessionId] = next;
    try { this.save(); }
    catch (error) {
      if (previous) this.records[sessionId] = previous;
      else delete this.records[sessionId];
      throw error;
    }
  }

  bind(session: TuiSessionRecord, runId: string, dispatch?: DispatchAttribution) {
    if (this.state.sessions[session.id]?.threadId !== session.threadId || this.blocksInput(session.id)) {
      throw new Error('Cannot start a run on this Session.');
    }
    this.write(session.id, {
      ...this.read(session.id), threadId: session.threadId,
      binding: dispatch ? { runId: id(runId), dispatch } : { runId: id(runId), interactive: true },
    });
  }

  finish(sessionId: string, runId: string) {
    const current = this.records[sessionId];
    if (current?.binding?.runId !== runId || this.blocksInput(sessionId)) throw new Error('Resident run changed.');
    this.write(sessionId, { ...current, binding: undefined });
  }

  /** Compare the validated native facts again inside the synchronous admission write. */
  admit(session: TuiSessionRecord, answer: {
    runId: string; requestId: string; interruptId: string; dispatchId?: string; resumesDispatchId?: string;
  }) {
    const { runId, requestId, interruptId, dispatchId, resumesDispatchId } = answer;
    const current = this.records[session.id];
    const owner = current?.binding;
    if (!owner || !runId || current.threadId !== session.threadId || this.state.sessions[session.id]?.threadId !== session.threadId
      || (owner.runId !== undefined && owner.runId !== runId)
      || (owner.legacyInterruptId !== undefined && owner.legacyInterruptId !== interruptId)
      || owner.dispatch?.dispatchId !== resumesDispatchId || !!owner.dispatch !== !!dispatchId
      || (dispatchId !== undefined && (!dispatchId.trim() || dispatchId === resumesDispatchId))
      || this.blocksInput(session.id, interruptId, requestId)) {
      throw new PetSessionReviewRefusedError('review_closed', 'Cannot verify ownership of this review.');
    }
    const receipt: ReviewDispatchReceipt = {
      ...(dispatchId ? { dispatchId } : {}), requestId: id(requestId), interruptId: id(interruptId), status: 'admitted',
    };
    const binding: Binding = owner.dispatch ? { runId, dispatch: owner.dispatch } : owner;
    const admitted = { threadId: session.threadId, binding, receipt };
    this.write(session.id, admitted);
    // The old owner and the new receipt together retain the continuation link.
    // A settlement may replace only its own admission, in one file replacement.
    return (evidence: ReviewSettlement) => {
      if (this.records[session.id] !== admitted) throw new Error('Review settlement does not match admission.');
      const status = evidence.consumed ? 'consumed' : evidence.safeToRetry ? 'retryable' : 'unknown';
      let next: Binding | undefined = binding;
      if (evidence.consumed) {
        if (!evidence.pendingInterrupt) next = undefined;
        else if (owner.dispatch && dispatchId) next = { runId, dispatch: { ...owner.dispatch, dispatchId } };
      }
      try {
        this.write(session.id, { threadId: session.threadId, binding: next, receipt: { ...receipt, status } });
      } catch (error) {
        this.records[session.id] = { ...admitted, receipt: { ...receipt, status: 'unknown' } };
        throw error;
      }
    };
  }
}
