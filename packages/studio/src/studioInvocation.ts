import { readPetInvocationContext, type PetInvocationScope } from './dispatch/petInvocationContext';
import type { PetReviewDispatch, PetWorkDispatch } from './dispatch/contracts';
import { isJsonObject, isJsonValue, parseHumanReviewResponse, type Deliverable, type JsonObject } from '@pinpawo/agent-contracts';
import type { PetSessionReviewRequest } from 'pinpawo/host-runtime';

export type StudioDispatchRequest = {
  kind?: never;
  petId: string;
  /** In-process cancellation before admission; never accepted from the wire. */
  signal?: AbortSignal;
  /** In-process Plugin only: a reserved session target, never accepted from the wire. */
  session?: { id: string; create?: boolean };
  request: string;
  /** In-process only: explicit shared file references, resolved by the Host. */
  attachments?: readonly Deliverable[];
  /** Producer-owned correlation data echoed by Studio; never passed to the Pet. */
  metadata?: JsonObject;
  idempotencyKey?: string;
  /**
   * In-process Plugin only: domain scope the Host admits as trusted. A wire
   * caller cannot claim it, or it could publish into another Plugin's domain.
   */
  scope?: PetInvocationScope;
  /** Trusted source identity for queue observation only; not Agent execution context. */
  origin?: PetInvocationScope;
  /** In-process only. Accepted priority supersedes this Pet's pending Studio inputs without interrupting work. */
  delivery?: PetWorkDispatch['delivery'];
};

/** Only the resident continuation can supply the parent, scope and source. */
export type StudioReviewDispatch = PetSessionReviewRequest & {
  kind: 'review';
  petId: string;
  sessionId: string;
  expectedContinuation?: PetReviewDispatch['expectedContinuation'];
};

/** Only the in-process Plugin that owns the scope may request this control. */
export type StudioStopDispatch = {
  kind: 'stop';
  petId: string;
  target: { sessionId: string; scope: PetInvocationScope; dispatchId: string };
  signal?: AbortSignal;
};

export type StudioDispatchInput = StudioDispatchRequest | StudioReviewDispatch | StudioStopDispatch;

/** The public wire form: Host-trusted fields are deliberately absent. */
export type StudioWireDispatchRequest = Omit<StudioReviewDispatch, 'expectedContinuation'>
  | Omit<StudioDispatchRequest, 'session' | 'scope' | 'origin' | 'delivery' | 'attachments' | 'signal'>;

/** Proof that Studio accepted the one-way dispatch; not an Agent execution handle. */
export type StudioDispatchReceipt = {
  petId: string;
  invocationId: string;
  metadata?: JsonObject;
};

/** The dispatch a Plugin's tool is running in, as Studio admitted it. */
export type StudioInvocation = {
  petId: string;
  invocationId: string;
  sessionId?: string;
  scope?: PetInvocationScope;
};

/**
 * Read from inside a Plugin Toolkit's tool: the admitted dispatch this call
 * belongs to, or undefined outside one. Tool arguments can never supply it.
 */
export function readStudioInvocation(): StudioInvocation | undefined {
  const context = readPetInvocationContext();
  if (!context) return undefined;
  return {
    petId: context.petId,
    invocationId: context.dispatchId,
    ...(context.sessionId ? { sessionId: context.sessionId } : {}),
    ...(context.scope ? { scope: context.scope } : {}),
  };
}

function hasOnlyKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(record).every((key) => allowed.has(key));
}

function readNonEmptyString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Parse the transport-neutral JSON form of one Studio dispatch request. */
export function parseStudioDispatchRequest(value: unknown): StudioWireDispatchRequest | null {
  if (!isJsonObject(value)) return null;
  const petId = readNonEmptyString(value, 'petId');
  if (value.kind === 'review') {
    const sessionId = readNonEmptyString(value, 'sessionId');
    const requestId = readNonEmptyString(value, 'requestId');
    const interruptId = readNonEmptyString(value, 'interruptId');
    if (!hasOnlyKeys(value, ['kind', 'petId', 'sessionId', 'requestId', 'interruptId', 'value'])
      || !petId?.trim() || !sessionId?.trim() || !requestId?.trim() || !interruptId?.trim()
      || !isJsonObject(value.value) || !hasOnlyKeys(value.value, ['decisions'])
      || !Array.isArray(value.value.decisions) || !value.value.decisions.length) return null;
    const decisions = value.value.decisions.map(parseHumanReviewResponse);
    if (!decisions.every(decision => decision !== null)) return null;
    return { kind: 'review', petId: petId.trim(), sessionId: sessionId.trim(), requestId, interruptId, value: { decisions } };
  }
  const request = typeof value.request === 'string' ? value.request : null;
  const idempotencyKey = value.idempotencyKey === undefined
    ? undefined
    : readNonEmptyString(value, 'idempotencyKey');
  if (
    !petId
    || request === null
    || !hasOnlyKeys(value, ['petId', 'request', 'metadata', 'idempotencyKey'])
    || (value.metadata !== undefined && (!isJsonObject(value.metadata) || !isJsonValue(value.metadata)))
    || (value.idempotencyKey !== undefined && !idempotencyKey)
  ) return null;
  return {
    petId,
    request,
    ...(value.metadata !== undefined ? { metadata: value.metadata as JsonObject } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}
