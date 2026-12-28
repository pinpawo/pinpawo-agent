import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parsePendingInterruptProjection, prepareReviewDecision } from '@pinpawo/agent-session';
import type { BoundHeadReview, HeadReplyOptions, StudioPluginContext } from '@pinpawo/studio-core';
import { channelParticipantId } from './channelParticipants';
import { ChannelAccessError, type ChannelService } from './channelService';
import type { ChannelMessageRow } from './store/channelStore';

function fingerprint(pending: unknown) {
  return createHash('sha256').update(JSON.stringify(pending)).digest('hex');
}

// Only a scoped lifecycle wait can mint this binding. Keep a digest of the
// projection so even changes under the same interrupt ID invalidate the reply.
export function reviewAuthority({ pendingReview, reviewWait }: HeadReplyOptions): ChannelMessageRow['authority'] {
  if (!pendingReview || !reviewWait?.dispatchId) return;
  const pending = parsePendingInterruptProjection(reviewWait.pendingInterrupt);
  if (!pending || pending.interruptId !== pendingReview.interruptId) return;
  return { kind: 'review', ...pendingReview, dispatchId: reviewWait.dispatchId, fingerprint: fingerprint(pending) };
}

export function isReviewReminder(message: ChannelMessageRow) {
  // A reserved reference can suppress normal work, but can never confer authority.
  return message.authority?.kind === 'review'
    || (message.externalRef?.startsWith('head-reply:') && message.externalRef.includes(':review:'));
}

export async function bindChannelReview(
  service: ChannelService, studio: StudioPluginContext, channelId: string, petId: string, messageId: string,
  check: () => void,
): Promise<BoundHeadReview | null | undefined> {
  const read = (id: string) => service.store.getMessage(channelId, id);
  const reply = await read(messageId);
  if (!reply?.replyTo) return null;
  const reminder = await read(reply.replyTo);
  if (!reminder) return null;
  if (!isReviewReminder(reminder)) return undefined;
  const target = reminder.authority;
  if (target?.kind !== 'review' || reminder.author.kind !== 'pet' || reminder.author.id !== petId
    || !reminder.replyTo || reminder.externalRef !== `head-reply:${reminder.replyTo}:review:${target.interruptId}`
    || reply.author.kind !== 'human' || reply.authority?.kind !== 'studio' || reply.sequence <= reminder.sequence) return null;
  // The canonical reply and any explicitly selected Pet must agree on the target.
  const recipient = channelParticipantId('pet', petId);
  if (reply.mentions.some(m => m.participantId.startsWith('pet:') && m.participantId !== recipient)) return null;
  const source = await read(reminder.replyTo);
  if (!source || source.author.kind !== 'human' || source.author.id !== reply.author.id
    || source.authority?.kind !== 'studio' || source.sequence >= reminder.sequence) return null;

  const { sessionId, interruptId, dispatchId, fingerprint: expectedFingerprint } = target;
  const { author } = reply;
  async function authorize() {
    check();
    await service.requireMember(channelId, { kind: 'pet', id: petId });
    await service.requireMember(channelId, author);
    const binding = await service.getSession(channelId, petId);
    const client = await studio.clients.get(author.id);
    if (!binding?.registered || binding.sessionId !== sessionId || !client || client.revokedAt) {
      throw new ChannelAccessError('Review unavailable.');
    }
    check();
  }

  async function currentPrompt() {
    await authorize();
    const { session } = await studio.petSessions.snapshot(petId, sessionId, { timelineLimit: 0 });
    const pending = parsePendingInterruptProjection(session.pendingInterrupt);
    if (session.sessionId !== sessionId || session.activeRun || !pending || pending.interruptId !== interruptId
      || fingerprint(pending) !== expectedFingerprint || pending.payload.interactions.length !== 1) return;
    const { options } = pending.payload.interactions[0]!;
    // Standard prompts may also offer thread authorization and text feedback.
    // Neither can be selected here. Unknown option sets belong in the Session UI.
    const byId = new Map(options.map(option => [option.id, option]));
    const approve = byId.get('approve');
    const reject = byId.get('reject');
    if (byId.size !== options.length || approve?.batchSubmission !== 'defer' || approve.input
      || reject?.batchSubmission !== 'defer' || !reject.rejectAll || reject.input
      || options.some(option => !['approve', 'reject', 'approve-and-authorize-thread', 'respond'].includes(option.id))) return;
    check();
    return pending;
  }

  const bound = await currentPrompt();
  if (!bound) return null;
  let used = false;
  return {
    body: reply.body,
    optionIds: ['approve', 'reject'],
    async submit(selectedOptionId) {
      if (used || (selectedOptionId !== 'approve' && selectedOptionId !== 'reject')) throw new ChannelAccessError('Invalid review decision.');
      used = true;
      const prepared = prepareReviewDecision({ pendingInterrupt: bound, responses: [], optionId: selectedOptionId });
      if (!prepared.ok || !prepared.shouldSend || !isDeepStrictEqual(await currentPrompt(), bound)
        || !isDeepStrictEqual(await read(messageId), reply) || !isDeepStrictEqual(await read(reminder.messageId), reminder)
        || !isDeepStrictEqual(await read(source.messageId), source)) throw new ChannelAccessError('Review changed.');
      await authorize();
      await studio.dispatch({
        kind: 'review', petId, sessionId, interruptId, requestId: messageId,
        expectedContinuation: { dispatchId, sourceMessageId: source.messageId, scope: { namespace: 'channel', id: channelId } },
        value: { decisions: [prepared.decision] },
      });
    },
  };
}
