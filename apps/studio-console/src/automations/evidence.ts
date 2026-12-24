import type { DispatchRecord, LiveEvent } from '../dispatchActivity';
import type { Delivery, Schedule } from './model';

type Link = { petId: string; channelId: string; sessionId?: string; externalRef: string };
type Output = Link & { kind: 'output'; invocationId: string; resumesInvocationId?: string };
type Write = Link & ({ kind: 'saved'; messageId: string } | { kind: 'failed'; error: string });
export type MessageFact = Output | Write;
export type Observations = { dispatches: DispatchRecord[]; messages: MessageFact[] };

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function id(value: unknown): value is string {
  return typeof value === 'string' && !!value;
}

// Store only correlation fields, never the output or the Channel message body.
// The Channel write and dispatch can be observed in either order.
export function messageFact(event: LiveEvent): MessageFact | undefined {
  const payload = object(event.payload);
  const { invocationId, resumesInvocationId, channelId, petId, externalRef } = payload;
  const sessionId = id(payload.sessionId) ? payload.sessionId : undefined;
  if (event.source === 'resident-pet' && event.type === 'dispatch.message') {
    const scope = object(payload.scope);
    const { messageId } = object(payload.message);
    if (id(invocationId) && id(petId) && scope.namespace === 'channel' && id(scope.id) && id(messageId)) {
      return { kind: 'output', invocationId, petId, channelId: scope.id, sessionId, externalRef: messageId,
        ...(id(resumesInvocationId) ? { resumesInvocationId } : {}) };
    }
  }
  if (event.source !== 'channel' || !id(channelId) || !id(externalRef)) return;
  const author = object(payload.author);
  if (event.type === 'channel.message.created' && author.kind === 'pet' && id(author.id) && id(payload.messageId)) {
    return { kind: 'saved', petId: author.id, channelId, externalRef, messageId: payload.messageId };
  }
  if (event.type === 'channel.message_failed' && id(petId)) {
    return { kind: 'failed', petId, channelId, sessionId, externalRef,
      error: id(payload.error) ? payload.error : 'No reason recorded' };
  }
}

export function receiptEvidence(row: Delivery | Schedule, { dispatches, messages }: Observations) {
  const { receipt, channelId } = row;
  const petId = 'scheduleId' in row ? row.petId : row.targetPetId;
  const matches = (pet: string, channel?: string, session?: string) =>
    (!petId || petId === pet) && (!channelId || !channel || channelId === channel)
    && (!receipt?.sessionId || !session || receipt.sessionId === session);

  const runs = dispatches.filter(item => item.source === 'lifecycle'
    && (!item.scope || item.scope.namespace === 'channel') && matches(item.petId, item.scope?.id, item.sessionId));
  const outputs = messages.filter((item): item is Output => item.kind === 'output'
    && matches(item.petId, item.channelId, item.sessionId));
  // A review can be resumed multiple times. Join only via explicit invocation links.
  const ids = new Set<string>();
  if (receipt?.invocationId) ids.add(receipt.invocationId);
  const links = [...runs, ...outputs];
  for (const parent of ids) {
    for (const item of links) if (item.resumesInvocationId === parent) ids.add(item.invocationId);
  }
  const lastId = [...ids].at(-1);
  const run = runs.find(item => item.invocationId === lastId);
  const writes = outputs.filter(item => ids.has(item.invocationId)).map(output => ({
    output,
    results: messages.filter((item): item is Write => item.kind !== 'output'
      && item.externalRef === output.externalRef && item.channelId === output.channelId && item.petId === output.petId
      && (!item.sessionId || !output.sessionId || item.sessionId === output.sessionId)),
  }));
  return { run, lastId, writes };
}
