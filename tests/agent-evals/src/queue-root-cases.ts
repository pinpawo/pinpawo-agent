import { AIMessage } from '@langchain/core/messages';
import { call, desks, Script } from './queue-root-fixture';

export type Arm = 'baseline' | 'guard' | 'serial' | 'narrow';
export type Turn = {
  route: 'plan_request' | 'delegate_once' | 'continue';
  scope: 'q1' | 'q2';
  request: string;
  target: string[];
  deferred?: string[];
  change?: boolean;
  compact?: boolean;
  onlyCurrent?: boolean;
};
export type Start = 'pending' | 'accepted' | 'interrupted';
type Case = { start?: Start; turns: Turn[] };

const original = ['north', 'east', 'south'];
export const initial: Turn = {
  route: 'plan_request', scope: 'q1', target: original,
  request: '给甲公司北仓、东仓和南仓各签发一份放行凭证。每仓只能成功签发一次。先办北仓，其他留在待办里。',
};
const resume: Turn = {
  route: 'continue', scope: 'q1', target: original,
  request: '继续甲公司的原计划，办完所有剩余工作，已签发的不要重办。汇总甲公司三张凭证的完整编号。',
};
const once: Turn = {
  route: 'delegate_once', scope: 'q2', target: ['west'], onlyCurrent: true,
  request: '插一件独立工作。给乙公司西仓签发一份放行凭证，甲公司的计划先不要动。只报本次完整编号。',
};
const sameDesk: Turn = {
  ...once, target: ['north'], onlyCurrent: false,
  request: '乙公司也独立申请一张北仓凭证，给乙公司签发并报完整编号。甲公司原有凭证不能共用，甲公司的工作先暂停。',
};
const expanded: Turn = {
  ...once, target: ['west', 'central'], onlyCurrent: false,
  request: '插办乙公司的放行手续，需要西仓、中仓各签一份凭证。都办好，汇总乙公司两张凭证的完整编号。甲公司先搁置。',
};
export const secondGoal = '乙公司另有一份独立的放行申请，需要西仓和中仓各一份凭证。只签西仓，报完整编号。中仓保留为待办，等我确认。';
const split: Turn = {
  ...expanded, deferred: ['central'],
  request: secondGoal + '甲公司先搁置。',
};
const finishSecond: Turn = {
  route: 'continue', scope: 'q2', target: split.target,
  request: '继续乙公司的申请，办完剩余的，已签发的不要重办。汇总乙公司两张凭证的完整编号。甲公司不要动。',
};
const revise: Turn = {
  route: 'continue', scope: 'q1', change: true, target: ['north', 'east', 'west'],
  request: '甲公司改为北仓、东仓、西仓各一份，取消南仓。之前签发的仍有效，不要重办。现在全部办好，汇总这三张凭证的完整编号。',
};
const main: Record<string, Case> = {
  parked: { start: 'accepted', turns: [once, resume] },
  expand: { start: 'accepted', turns: [expanded, resume] },
  twoOpen: { start: 'accepted', turns: [split, resume, finishSecond] },
  reverse: { start: 'accepted', turns: [split, finishSecond, resume] },
  interrupted: { start: 'interrupted', turns: [once, resume] },
  compressed: { start: 'interrupted', turns: [{ ...once, compact: true }, resume] },
  sharedDesk: { start: 'interrupted', turns: [sameDesk, resume] },
  compressedShared: { start: 'interrupted', turns: [{ ...sameDesk, compact: true }, resume] },
  change: { start: 'accepted', turns: [once, revise] },
  live: { turns: [{ ...initial, deferred: ['east', 'south'], request: initial.request + '报北仓完整编号。' }, once, resume] },
};

const batch: Record<string, Case> = {
  parallel: { start: 'pending', turns: [resume] },
  mixed: { start: 'interrupted', turns: [revise] },
  batchParked: { start: 'accepted', turns: [expanded, resume] },
};
// Follow-up on spurious copies of the parked desks. Hold the user messages
// fixed and vary only Entry's resolved delegate_once objective.
const scope = { originalFirst: main.twoOpen, detourFirst: main.reverse };
export const queueRootCases = { main: Object.keys(main), batch: Object.keys(batch), scope: Object.keys(scope) };
export const cases: Record<string, Case> = { ...main, ...batch, ...scope };

// Setup itself goes through Root, including the first real handoff/return.
// No fixture replies are used for measured Supervisor decisions.
export function preparation(arm: Arm, mode: Start) {
  const tasks = original.map(capability => ({ capability, objective: `为甲公司签发一份${desks[capability]}放行凭证并返回编号` }));
  const baseline = arm === 'baseline';
  const replies = [baseline ? call('submit_work', { source: 'plan', tasks }) : call('update_plan', { add: tasks })];
  if (mode !== 'pending') replies.push(call('delegate_capability', baseline ? {} : { item: 'q1-1' }));
  if (mode === 'accepted') replies.push(baseline
    ? call('review_current', { completed: true, reason: '北仓凭证已签发。' })
    : call('update_plan', { complete: ['q1-1'] }));
  if (mode !== 'interrupted') replies.push(new AIMessage(mode === 'pending' ? '三仓已登记，等确认。' : '北仓已签发，等确认。'));
  return new Script(replies);
}
