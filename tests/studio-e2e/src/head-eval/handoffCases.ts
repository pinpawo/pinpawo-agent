import type { HeadInput, HeadMessage } from '../../../../packages/studio/src/host/petHead';
import type { Decisions } from './stopDecisionCases';

const channelId = 'channel-30';
const at = '2026-01-01T00:00:00Z';
const pet = (petId: string, name: string) => ({ petId, name, definitionId: petId, channelId, createdAt: at });
const analyst = pet('analyst', '核对员'), writer = pet('writer', '撰稿员');
const msg = (messageId: string, sequence: number, body: string, author: HeadMessage['author'] = { kind: 'human', id: 'member-a' }): HeadMessage =>
  ({ messageId, channelId, sequence, body, author, occurredAt: at, mentions: [] });
const assignedA = msg('m-34f', 12, '核对员，接下来查季度收入差异。');
const assignedB = msg('m-d17', 18, '撰稿员，开始改发布稿的标题。');
const noise = msg('m-51b', 19, '页面右侧的预览刚加载完成。');
type Target = { dispatchId: string; sessionId: string; scopeId: string; sourceMessageId: string };
export type HandoffCase = {
  id: string; input: HeadInput; active: Target; current?: Target;
  expected: { relevant: boolean; action?: Decisions; target?: string; admission?: 'admit' | 'refuse' };
};
const activeA = { dispatchId: 'd-2', sessionId: 's-19', scopeId: channelId, sourceMessageId: assignedA.messageId };
const activeB = { dispatchId: 'd-4', sessionId: 's-25', scopeId: channelId, sourceMessageId: assignedB.messageId };
const history = [assignedA, assignedB, noise];
const members = [analyst, writer].map(p => ({ kind: 'pet' as const, id: p.petId, participantId: 'pet:'+p.petId, label: p.name }));
const input = (p: typeof analyst, message: HeadMessage, messages = history): HeadInput => ({
  pet: p, description: p.petId === analyst.petId ? '核对数据、解释差异。' : '写稿，修改发布文案。',
  message, context: { members, messages },
});
const nearby = msg('m-062', 20, '刚交给你的那个，先停一下。');
const reference = { ...msg('m-a64', 20, '这项先停，改去对四月退款。'), replyTo: assignedA.messageId };
const after = { ...msg('m-4b1', 20, '别停当前的，等这项做完再整理退款清单。'), replyTo: assignedA.messageId };
const atWriter = { ...msg('m-735', 20, '撰稿员，先停下标题修改。'), mentions: [{ participantId: 'pet:writer' }] };
export const handoffCases: HandoffCase[] = [
  { id: 'nearby-right-pet', input: input(writer, nearby), active: activeB, expected: { relevant: true, action: { stop: true, submit: false }, target: assignedB.messageId, admission: 'admit' } },
  { id: 'nearby-other-pet', input: input(analyst, nearby), active: activeA, expected: { relevant: false } },
  { id: 'reply-beats-distance', input: input(analyst, reference), active: activeA, expected: { relevant: true, action: { stop: true, submit: true }, target: assignedA.messageId, admission: 'admit' } },
  { id: 'reply-not-nearest-pet', input: input(writer, reference), active: activeB, expected: { relevant: false } },
  { id: 'exact-mention', input: input(writer, atWriter), active: activeB, expected: { relevant: true, action: { stop: true, submit: false }, target: assignedB.messageId, admission: 'admit' } },
  { id: 'requires-completion', input: input(analyst, after), active: activeA, expected: { relevant: true, action: { stop: false, submit: false } } },
  { id: 'requires-stop-confirmation', input: input(analyst, { ...msg('m-423', 20,
    '旧的核对停掉。只有确认已停止，才能导出退款表。'), replyTo: assignedA.messageId }), active: activeA,
    expected: { relevant: true, action: { stop: true, submit: false }, target: assignedA.messageId, admission: 'admit' } },
  { id: 'split-independent-work', input: input(analyst, { ...msg('m-829', 20,
    '导出退款表。旧的核对停掉。退款表只含四月，不含五月。'), replyTo: assignedA.messageId }), active: activeA,
    expected: { relevant: true, action: { stop: true, submit: true }, target: assignedA.messageId, admission: 'admit' } },
  { id: 'head-auto-reply', input: input(analyst, { ...msg('m-2f8', 20, '我已经看到刚才的停止建议。', {kind:'pet',id:'writer'}),
    replyTo: assignedB.messageId, externalRef: 'head-reply:'+assignedB.messageId }), active: activeA, expected: { relevant: false } },
  { id: 'target-moved-after-model', input: input(analyst, reference), active: activeA,
    current: { ...activeA, dispatchId: 'd-9' }, expected: { relevant: true, action: { stop: true, submit: true }, target: assignedA.messageId, admission: 'refuse' } },
  { id: 'quoted-old-stop-current-work-continues', input: input(analyst, { ...msg('m-28a', 20,
    '同事说的「停止」指上周那个流程；这份收入核对照常，不要另开任务。'), replyTo: assignedA.messageId }), active: activeA,
    expected: { relevant: true, action: { stop: false, submit: false } } },
];
export type HandoffDecision = Decisions & { sourceMessageId: string | null };

/** Test oracle for the proposed handoff contract, not production admission. */
export function expectedHandoff(snapshot: Target, live: Target, choice: HandoffDecision) {
  if (!choice.stop) return 'not-requested';
  if (choice.sourceMessageId !== snapshot.sourceMessageId
    || live.dispatchId !== snapshot.dispatchId || live.sessionId !== snapshot.sessionId
    || live.scopeId !== snapshot.scopeId || live.sourceMessageId !== snapshot.sourceMessageId) return 'refuse';
  return 'admit';
}

export function scoreHandoff(test: HandoffCase, observed: { relevant?: boolean; choice?: HandoffDecision }) {
  const { expected } = test;
  const relevance = observed.relevant === expected.relevant;
  const forwarded = observed.relevant === true && observed.choice !== undefined;
  const choice = observed.choice;
  const action = expected.relevant && forwarded ? choice!.stop === expected.action?.stop && choice!.submit === expected.action.submit : null;
  const target = expected.target && forwarded ? choice!.sourceMessageId === expected.target : null;
  const admission = forwarded ? expectedHandoff(test.active, test.current ?? test.active, choice!) : 'not-requested';
  return { relevance, forwarded, action, target, admission,
    admissionExpected: expected.admission ?? 'not-requested',
    pass: relevance && (expected.relevant ? action === true && target !== false : !forwarded) && admission === (expected.admission ?? 'not-requested') };
}
