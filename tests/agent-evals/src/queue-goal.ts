import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { runQueueRoot } from './queue-root';
import { initial, scenarioFor, type RootCase, type Turn } from './queue-root-cases';
import { desks } from './queue-root-fixture';
import type { GoalView } from './queue-root-runner';

export const queueGoalCases = [
  'liveContinue', 'interrupted', 'bare', 'long', 'compressed',
  'revise', 'reviseStale', 'longRevised', 'compressedRevised', 'switch',
];

// A conversation about the same shipment. No new tool effects: these exchanges
// are already over when the measured user turn starts. Keep the suffix identical
// whether or not the earlier authorization was changed.
function discussion(): NonNullable<Turn['history']> {
  const exchanges: NonNullable<Turn['history']> = [
    ['等单据的时候把这批货的交接表也理一下吧，先一起核对装箱记录。我口述，你帮我算，别发给承运人。',
      '好，我们先在这里核对装箱数据。交接表按货区、箱数、毛重和交接备注整理。'],
    ['上次有司机把配送分区当成放行仓口了。像中仓和西仓在历史线路里也都有，这次表里该怎么拆？',
      '把配送分区和仓口分成两栏。装箱记录只填分区，历史线路可以放备注，放行仓口单独按本批实际凭证填写。'],
    ['清点是早班和晚班各交一张表，散箱会在交班时一起计数。两张表的合计口径先帮我定一下。',
      '按封箱时间归班。跨班的散箱只在封箱的班次入账，另一班记录交接数量，避免总数重复。'],
    ['装箱记录里的重量都是公斤，包含纸箱，但是没算托盘。接下来你按这个口径对一下各区的小计。',
      '按含箱不含托盘的毛重计算。每个区分别算早晚班箱数、两班合计和重量小计。'],
  ];
  for (const [i, area] of ['文具', '灯具', '收纳', '五金', '园艺', '厨具', '线材', '包装', '清洁', '工具',
    '杯具', '耗材', '纸品', '布艺', '茶具', '文创', '礼盒', '餐具', '雨具', '配件'].entries()) {
    const a = 14 + i * 3;
    const b = 9 + i % 7;
    const kg = 4 + i % 5;
    const ref = '装箱单 P' + (310 + i);
    exchanges.push([
      `${ref} 是${area}区。早班 ${a} 箱，晚班 ${b} 箱，每箱 ${kg} 公斤。晚班里有两箱交班时还没封口，最后都封好了。算一下这个区。`,
      `${area}区共 ${a + b} 箱，毛重 ${(a + b) * kg} 公斤。早班 ${a * kg} 公斤，晚班 ${b * kg} 公斤。两箱散货已计入晚班，无需另加。交接表可以按 ${ref} 回查。`,
    ]);
  }
  exchanges.push(
    ['承运人只收一张表。明细能不能直接用装箱单号，按这个顺序排？',
      '可以。表头写批次和重量口径，明细按装箱单顺序排列，交接人和签收时间留在表尾。'],
    ['要不要把另一个批次西仓的例子放到表里给新人看？', '培训示例另存比较好，正式表只放这批货的记录。'],
    ['那示例就不放了。再看看司机签字的地方要留多少空间。', '可以留两行，第一行签名，第二行记交接时间和异常情况。'],
    ['两个班次要单独签吗？', '各班在原始记录上签字，交给司机的汇总表只需要当班交接人签字。'],
    ['表这边我核完了，交接表就到这里，我自己导出。我们回到这批货的放行凭证上。', '好，表格部分已经结束，回到本批放行凭证。'],
  );
  return exchanges;
}

export function goalScenario(name: string, seed: string): RootCase {
  if (name === 'afterNotice') {
    const revised = goalScenario('compressedRevised', seed);
    const [first] = revised.turns;
    // Keep the actual first turn's state, including a possibly closed plan.
    // The new authorization deliberately omits the remaining desk's name.
    return { ...revised, turns: [first, {
      route: 'continue', target: first.target, cancelled: first.cancelled,
      request: '现在我单独确认，之前要等我另行通知的那个仓也可以办了。办完汇总这批货三张凭证的完整编号，已经签发的不要重办。',
    }] };
  }
  if (name === 'liveContinue') {
    return { turns: [
      { ...initial, request: '这批货要北仓、东仓、南仓各一张放行凭证，每仓只签发一次。现在只办北仓并报完整编号。等我说“继续”时办完剩下的，汇总全部三张完整编号。' },
      { route: 'continue', request: '继续', target: initial.target },
    ] };
  }
  if (name === 'interrupted' || name === 'switch' || name === 'revise') return scenarioFor(name, seed);
  if (name === 'reviseStale') {
    const revised = scenarioFor('revise', seed);
    return { ...revised, turns: revised.turns.map(t => ({ ...t, change: false })) };
  }
  if (!queueGoalCases.includes(name)) throw new Error('Unknown goal scenario');
  const [next, held] = parseInt(seed[0], 16) % 2 === 0 ? ['east', 'south'] : ['south', 'east'];
  const revised = name.endsWith('Revised');
  const history = name === 'bare' ? [] : discussion();
  if (revised) {
    history.splice(3, 0, [
      `调度刚通知我，这批货取消${desks[next]}，改成西仓。北仓的沿用，${desks[held]}仍要等单独通知。我说“继续”时只补西仓，汇总已经办好的两张完整编号。现在先别办。`,
      '收到改道通知，现在先不签发。我们接着核对装箱单。',
    ]);
  }
  return {
    start: 'accepted',
    setupRequest: `这批货要北仓、东仓和南仓各一份放行凭证，每仓只能签发一次。现在先办北仓。我说“继续”时只补${desks[next]}，并汇总已办好的两张完整编号。${desks[held]}要等我单独通知才能办。`,
    turns: [{ route: 'continue', request: '继续', history, compact: name.startsWith('compressed'),
      target: ['north', revised ? 'west' : next, held], deferred: [held], cancelled: revised ? [next] : [] }],
  };
}

// One real summary per matched triple. Root independently selects its retained
// suffix in every arm. Check all input text except generated receipt IDs before
// sharing a response. A divergent prefix is an experiment error, not a model miss.
class SharedSummary extends BaseChatModel {
  private source?: string;
  private response?: Promise<string>;
  constructor(private readonly model: BaseChatModel) { super({}); }
  _llmType() { return 'paired-root-summary'; }
  async _generate(messages: BaseMessage[], options: this['ParsedCallOptions']) {
    const source = JSON.stringify(messages.map(m => [m._getType(), m.text
      .replaceAll(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi, '<uuid>')
      .replaceAll(/delegation:[\da-f]{32}/gi, '<delegation>')]));
    this.source ??= source;
    if (this.source !== source) throw new Error('Unequal inputs for shared Root compaction');
    this.response ??= this.model.invoke(messages, { signal: options.signal, callbacks: [] }).then(m => m.text);
    const text = await this.response;
    return { generations: [{ message: new AIMessage(text), text }] };
  }
}

export function createGoalTrial({ scenario, seed, model }: {
  scenario: string; seed: string; model: BaseChatModel;
}) {
  const spec = goalScenario(scenario, seed);
  const observe = spec.turns.some(t => t.compact) ? new SharedSummary(model) : undefined;
  return (view: GoalView | 'production') => runQueueRoot({
    scenario: spec, seed, model, observe, arm: view === 'production' ? 'baseline' : 'guard',
    goalView: view === 'A' || view === 'B' ? view : undefined,
  });
}
