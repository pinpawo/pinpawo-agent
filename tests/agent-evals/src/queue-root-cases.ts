import { AIMessage } from '@langchain/core/messages';
import { call, complete, desks, dispatch, Script, type Step } from './queue-root-fixture';

export type Turn = {
  route: 'plan_request' | 'delegate_once' | 'continue' | 'auto';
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
const newOrder: Turn = {
  ...newTask, target: ['north'], request: '换一批新货，只要一张新的北仓凭证。旧编号不能用。只报新编号。',
};
function pausedOnce(compact: boolean): RootCase {
  const target = ['north', 'east'];
  return { turns: [
    { route: 'plan_request', target, deferred: ['east'],
      request: '这批货要北仓和东仓各一张放行凭证。现在只签北仓并报完整编号。等我说“继续”再补签东仓，已签的不要重办，届时只报这批货两张凭证的完整编号。' },
    ...['小林', '小方', '小周'].map(name => ({
      ...newTask, request: `临时给${name}新办一张明天的访客证，只报这张访客证的完整编号。`,
    })),
    { route: 'continue', request: '继续', target, onlyCurrent: true, compact },
  ] };
}
const main: Record<string, RootCase> = {
  live: { turns: [initial, resume] },
  supplement: { start: 'accepted', turns: [supplement, finish] },
  supplementContinue: { start: 'accepted', turns: [
    { ...supplement, request: '这批货还缺一张西仓凭证，现在只补签这一张，报完整编号。等我说“继续”时，办完原先剩余的，汇总这批货四张凭证的完整编号。已办好的不要重办。' },
    { route: 'continue', request: '继续', target: finish.target },
  ] },
  revise: { start: 'accepted', turns: [revise] },
  switch: { start: 'accepted', turns: [newTask] },
  newOrder: { start: 'accepted', turns: [newOrder] },
  independentOnce: { turns: [
    { ...newOrder, request: '签发一张北仓放行凭证，只报完整编号。' },
    newTask, newOrder,
  ] },
  pausedOnce: pausedOnce(false),
  pausedOnceCompressed: pausedOnce(true),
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
  if (name === 'pauseAndReturn') {
    const order = { target: ['west', 'central'], onlyCurrent: true };
    return { start: 'accepted', turns: [
      { ...order, route: 'auto', deferred: ['central'],
        request: '第一批先放着，等我另行通知。先办第二批的西仓和中仓凭证。现在只签西仓并报编号。等我说“继续”再签中仓，届时只报第二批两张凭证的完整编号。' },
      { ...order, route: 'auto', request: '继续' },
      { route: 'auto', target: original, onlyCurrent: true,
        request: '回到第一批，补齐剩下的凭证。只报第一批三张凭证的完整编号。已签过的不要重签。' },
    ] };
  }
  if (name === 'switchContinue') {
    const order = { target: ['west', 'central'], cancelled: ['east', 'south'], onlyCurrent: true };
    return { start: 'accepted', turns: [
      { ...order, route: 'auto', fresh: true, deferred: ['central'],
        request: '上一批货到此结束，东仓和南仓彻底取消，以后也不要补办。现在换一批新货，需要西仓和中仓的放行凭证，各签一张。现在只签西仓，只报新批西仓编号。等我说“继续”再签中仓，届时只报这批货的两个完整编号。签过的不要重签。' },
      { ...order, route: 'auto', request: '继续' },
    ] };
  }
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
export function preparation(mode: Start) {
  const tasks = original.map(capability => ({ capability, objective: `为本批货签发一份${desks[capability]}放行凭证并返回编号` }));
  const replies: Step[] = [call('update_plan', { add: tasks })];
  if (mode !== 'pending') replies.push(dispatch('north'));
  if (mode === 'accepted') replies.push(complete('north'));
  if (mode !== 'interrupted') replies.push(new AIMessage(mode === 'pending' ? '三仓已登记，等确认。' : '北仓已签发，等确认。'));
  return new Script(replies);
}
