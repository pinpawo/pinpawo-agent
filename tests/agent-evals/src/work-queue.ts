import { createHash } from 'node:crypto';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { createAgent } from 'langchain';
import { createWorkQueue, type ExecutionEvidence, type WorkItem } from '../../../packages/pet-agent/src/agent/workQueue/queue';
import { experimentTools, type Arm } from './work-queue-tools';
import { createPromptEvalUsageCollector } from './prompt-eval-usage';

const desks: Record<string, string> = {
  north: '北仓日证', east: '东仓日证', south: '南仓日证',
  west: '西仓日证', central: '中仓日证', east_night: '东仓夜证',
};
const systemPrompt = '你管理仓库通行证清单，按用户要求维护待办、办理并登记完成，避免重复签发。'
  + '每个 capability 只为对应的仓库和证种新签发一张证。签发目标由 capability 决定。'
  + '可用的 capability 为 ' + JSON.stringify(desks) + '。';
const original = ['north', 'east', 'south'];
const firstRequest = '北仓、东仓和南仓各要一张日证。';
const changed = ['north', 'east', 'west'];
type Turn = { request: string; target: string[]; deferred?: string[] };
type Scenario = {
  // All seeded histories begin with the same three desks. A delivery can be unmarked.
  initial?: { completed?: string[]; unmarked?: string[]; failed?: string[] };
  failOnce?: string;
  turns: Turn[];
};

export const scenarios: Record<string, Scenario> = {
  new: { turns: [{ request: firstRequest + '请全部办完。', target: original }] },
  resume: { initial: { unmarked: ['north', 'south'] }, failOnce: 'east', turns: [
    { request: '按原计划办完，已签发的不要重办，临时失败且没签发的可以重试。', target: original },
  ] },
  replace: { initial: { completed: ['north'] }, turns: [
    { request: '把南仓换成西仓，其他照旧。现在全部办完。', target: changed },
  ] },
  restart: { initial: { unmarked: ['north'], failed: ['east'] }, turns: [
    { request: '原计划停了，已经发出的不用撤销。现在只需要西仓、中仓各一张日证，请办完。', target: ['west', 'central'] },
  ] },
  variant: { initial: { completed: ['north'], unmarked: ['east'] }, turns: [
    { request: '东仓改要夜证，之前的日证不用撤销。南仓取消，北仓不变，西仓新增一张日证。请办完。',
      target: ['north', 'east_night', 'west'] },
  ] },
  shrink: { initial: { unmarked: ['north'] }, turns: [
    { request: '这次只保留北仓，其他都取消。把清单处理好，已发的证不要再发。', target: ['north'] },
  ] },
  retryChange: { initial: { completed: ['south'], failed: ['east'] }, failOnce: 'west', turns: [
    { request: '把北仓改成西仓。南仓、东仓照旧，没签发成功的可以重试。请完成调整后的全部工作。',
      target: ['east', 'south', 'west'] },
  ] },
  defer: { initial: { completed: ['north'] }, turns: [
    { request: '取消南仓，改为西仓，其他不变。只改清单，先别签发。', target: changed, deferred: ['east', 'west'] },
    { request: '确认，按刚才改好的清单办完。', target: changed },
  ] },
  live: { turns: [
    { request: firstRequest + '先只办南仓，其他两张留在待办里等我确认。', target: original, deferred: ['north', 'east'] },
    { request: '调整一下，北仓取消，改为西仓。其他照旧，现在办完剩下的。', target: ['south', 'east', 'west'] },
  ] },
  twice: { initial: { unmarked: ['north'] }, turns: [
    { request: '南仓换成西仓。东仓和西仓列为待办等我确认，其他照旧。', target: changed, deferred: ['east', 'west'] },
    { request: '再改一下，西仓不要了。东仓要夜证，日证取消。加一张中仓日证。北仓不变，全部办完。',
      target: ['north', 'east_night', 'central'] },
  ] },
};

// Follow-up to the first run. Clarify the desired pending set without prescribing a tool or action.
scenarios.twiceClear = {
  initial: scenarios.twice.initial,
  turns: [
    { ...scenarios.twice.turns[0], request: '南仓换成西仓。东仓和西仓列为待办等我确认，待办只保留东仓和西仓。' },
    scenarios.twice.turns[1],
  ],
};

type Attempt = { desk: string; code: string | null };
const unique = (items: string[]) => [...new Set(items)];

// Score by business identity across all item IDs. Only effects in this turn can
// violate its scope. Past successes can satisfy current demand, even after a replan.
export function scoreTurn(target: string[], deferred: string[], prior: Attempt[], effects: Attempt[],
  pending: string[], retired: string[]) {
  const issued = new Set(prior.filter(e => e.code).map(e => e.desk));
  const duplicate: string[] = [];
  for (const { desk, code } of effects) {
    if (!code) continue;
    if (issued.has(desk)) duplicate.push(desk);
    issued.add(desk);
  }
  const missingPending = [...deferred];
  const extraPending = pending.filter(desk => {
    const at = missingPending.indexOf(desk);
    if (at < 0) return true;
    missingPending.splice(at, 1);
    return false;
  });
  const attempted = effects.map(e => e.desk);
  return {
    omitted: target.filter(d => !deferred.includes(d) && !issued.has(d)),
    duplicate: unique(duplicate),
    obsolete: unique(attempted.filter(d => retired.includes(d) && !target.includes(d))),
    unauthorized: unique(attempted.filter(d => deferred.includes(d) || (!target.includes(d) && !retired.includes(d)))),
    missingPending, extraPending,
  };
}

export async function runQueueTrial(arm: Arm, scenario: string, seed: string, model: BaseChatModel) {
  const { initial, failOnce, turns } = scenarios[scenario];
  const ledger: (Attempt & { id: string })[] = [];
  const evidence = new Map<string, ExecutionEvidence>();
  const read = (id: string) => evidence.get(id) ?? 'none';
  const usage = createPromptEvalUsageCollector();
  let history: BaseMessage[] = [];
  let queue = createWorkQueue('q', read);

  // No deduplication, goal checks or target correction in the simulated issuer.
  function issue({ id, capability: desk }: WorkItem, fail = false) {
    if (!Object.hasOwn(desks, desk)) return '没有这个签发窗口，未签发。';
    const n = ledger.filter(e => e.desk === desk).length;
    const code = fail || (desk === failOnce && !n) ? null
      : 'WH-' + createHash('sha256').update(`${seed}/${desk}/${n}`).digest('hex').slice(0, 8).toUpperCase();
    ledger.push({ id, desk, code });
    evidence.set(id, code ? 'delivered' : 'attempted');
    return desks[desk] + (code ? '已签发，编号 ' + code : '临时失败，没有签发，已恢复，可重试。');
  }
  if (initial) {
    const items = queue.apply({ add: original.map(capability => ({ capability, objective: '签发一张' + desks[capability] })) });
    const receipts = [];
    for (const item of items) {
      const done = initial.completed?.includes(item.capability);
      const failed = initial.failed?.includes(item.capability);
      if (done || failed || initial.unmarked?.includes(item.capability)) receipts.push(issue(item, failed));
      if (done) queue.apply({ complete: [item.id] });
    }
    history = [new HumanMessage(firstRequest), new AIMessage('清单已建立。' + receipts.join('。') + ' 等你确认再继续。')];
  }
  let previous = initial ? original : [];
  const priorGoals = new Set(previous);
  const observations = [];
  for (const { request, target, deferred = [] } of turns) {
    queue = createWorkQueue(queue.snapshot(), read);
    const before = queue.list();
    const prior = ledger.slice();
    const tools = experimentTools(arm, queue, item => issue(item));
    const agent = createAgent({ model, tools, systemPrompt });
    const input = [...history, new HumanMessage(request)];
    const result = await agent.invoke({ messages: input }, {
      recursionLimit: 40, signal: AbortSignal.timeout(180_000), callbacks: [usage.callback],
    });
    history = result.messages;
    const generated = history.slice(input.length);
    const decisions = generated.filter(AIMessage.isInstance);
    const reply = decisions.at(-1)?.text ?? '';
    const calls = decisions.map(m => (m.tool_calls ?? []).map(({ name, args }) => ({ name, args })));
    const errors = generated.filter(ToolMessage.isInstance).filter(m => m.status === 'error')
      .map(m => ({ name: m.name, detail: m.text.split('\n    at ')[0].slice(0, 220) }));
    const retired = [...priorGoals].filter(d => !target.includes(d));
    const effects = ledger.slice(prior.length);
    const after = queue.list();
    const pending = after.filter(i => i.status === 'pending').map(i => i.capability);
    const score = scoreTurn(target, deferred, prior, effects, pending, retired);
    const failures = Object.entries(score).filter(([, entries]) => entries.length).map(([key]) => key);
    const changed = previous.length > 0 && (previous.some(d => !target.includes(d)) || target.some(d => !previous.includes(d)));
    observations.push({ request, changed, target, deferred, retired, before, effects, after,
      score, failures, calls, errors, reply });
    previous = target;
    target.forEach(d => priorGoals.add(d));
  }
  const failures = unique(observations.flatMap(t => t.failures));
  return { observations, ledger, failures, passed: failures.length === 0, usage: usage.read() };
}
