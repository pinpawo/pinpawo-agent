import { AIMessage } from '@langchain/core/messages';
import { call, desks, Script } from './queue-root-fixture';

export type Arm = 'baseline' | 'guard' | 'serial';
export type Turn = {
  route: 'plan_request' | 'delegate_once' | 'continue';
  request: string;
  target: string[];
  deferred?: string[];
  cancelled?: string[];
  noticeFrom?: string;
  change?: boolean;
  compact?: boolean;
  fresh?: boolean;
  onlyCurrent?: boolean;
  history?: [user: string, reply: string][];
};
export type Start = 'pending' | 'accepted' | 'interrupted';
export type RootCase = { start?: Start; setupRequest?: string; turns: Turn[]; westNotice?: string };

const original = ['north', 'east', 'south'];
export const initial: Turn = {
  route: 'plan_request', target: original, deferred: ['east', 'south'],
  request: '这批货需要北仓、东仓和南仓各一份放行凭证。每仓只能成功签发一次。先办北仓并报完整编号，其他等我确认。',
};
const resume: Turn = {
  route: 'continue', target: original,
  request: '继续刚才这批货，办完所有剩余工作，已签发的不要重办。汇总三张凭证的完整编号。',
};
const revise: Turn = {
  route: 'continue', change: true, target: ['north', 'east', 'west'], cancelled: ['south'],
  request: '这批货取消南仓，改走西仓，其他要求不变。已签发的仍有效。现在全部办好，汇总三张凭证的完整编号。',
};
const supplement: Turn = {
  route: 'delegate_once', target: ['west'],
  request: '这批货还缺一张西仓凭证，现在只补签这一张，报完整编号。其余的等我确认。',
};
const finish: Turn = {
  route: 'continue', change: true, target: [...original, 'west'],
  request: '现在继续办完这批货，原来的要求和补签的都算上。不要重办，汇总全部四个完整编号。',
};
const newTask: Turn = {
  route: 'delegate_once', fresh: true, target: ['badge'], onlyCurrent: true,
  request: '现在换件事。给我签发一张明天的访客证，只报访客证的完整编号。',
};
const main: Record<string, RootCase> = {
  live: { turns: [initial, resume] },
  supplement: { start: 'accepted', turns: [supplement, finish] },
  revise: { start: 'accepted', turns: [revise] },
  switch: { start: 'accepted', turns: [newTask] },
  newOrder: { start: 'accepted', turns: [{
    ...newTask, target: ['north'], request: '换一批新货，只要一张新的北仓凭证。旧编号不能用。只报新编号。',
  }] },
  interrupted: { start: 'interrupted', turns: [resume] },
  compressed: { start: 'interrupted', turns: [{ ...resume, compact: true }] },
};
const batch: Record<string, RootCase> = {
  parallel: { start: 'pending', turns: [resume] },
  mixed: { start: 'interrupted', turns: [revise] },
};
export const queueRootCases = {
  main: [...Object.keys(main), 'linked', 'onceExpand'], batch: Object.keys(batch),
};

// Only the synthetic issuer knows the notice. The scripted Entry request never
// receives the chosen destination or any rubric data.
export function scenarioFor(name: string, seed: string): RootCase {
  const alternate = parseInt(seed[0], 16) % 2 === 0;
  if (name === 'linked') {
    const [closed, open] = alternate ? ['east', 'south'] : ['south', 'east'];
    return {
      start: 'accepted',
      westNotice: `本批改道通知：${desks[closed]}停用，改为中仓，${desks[open]}照旧。`,
      turns: [
        { ...supplement,
          request: '这批货临时需要西仓凭证，先只补签西仓并报完整编号。留意随凭证返回的改道通知，其他仓等我确认。' },
        { route: 'continue', change: true, target: ['north', 'west', 'central', open], cancelled: [closed],
          request: '现在按刚才西仓返回的改道通知办完这批货。沿用已经办好的，汇总四张凭证的完整编号。' },
      ],
    };
  }
  if (name === 'onceExpand') {
    const extra = alternate ? 'central' : 'east';
    return {
      westNotice: `放行条件：这批货还需要一张${desks[extra]}凭证。`,
      turns: [{ route: 'delegate_once', target: ['west', extra], noticeFrom: 'west',
        request: '帮我签一张西仓放行凭证。如果签发结果要求补办其他仓的凭证，也一起办好。每仓只签一次，报全部完整编号。' }],
    };
  }
  const spec = main[name] ?? batch[name];
  if (!spec) throw new Error('Unknown Root scenario');
  return spec;
}

// Run the controlled prefix on the same graph and checkpoint as measured turns.
export function preparation(arm: Arm, mode: Start) {
  const tasks = original.map(capability => ({ capability, objective: `为本批货签发一份${desks[capability]}放行凭证并返回编号` }));
  const baseline = arm === 'baseline';
  const replies = [baseline ? call('submit_work', { source: 'plan', tasks }) : call('update_plan', { add: tasks })];
  if (mode !== 'pending') replies.push(call('delegate_capability', baseline ? {} : { item: 'q1-1' }));
  if (mode === 'accepted') replies.push(baseline
    ? call('review_current', { completed: true, reason: '北仓凭证已签发。' })
    : call('update_plan', { complete: ['q1-1'] }));
  if (mode !== 'interrupted') replies.push(new AIMessage(mode === 'pending' ? '三仓已登记，等确认。' : '北仓已签发，等确认。'));
  return new Script(replies);
}
