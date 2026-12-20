type Pair = [string, string];
type Criteria = { knowledge: Pair; decisions: Pair; state: Pair };

// 只评摘要覆盖的历史。每次压缩时，最近五轮仍在原对话中。
const manualFacts: Pair = [
  '保留老人想自己选餐、又怕麻烦孩子的顾虑。',
  '讲清家庭同款的原意，老人选菜，异地家人共享食谱、各自做同一道菜，通话有了话题。',
];
const manualDecisions: Pair = [
  '记得全年礼盒销售已撤销，体验后也不推销。',
  '记得居民可单独免费体验一次，不需要子女一起报名。',
];
const libraryFacts: Pair = [
  '保留两个周六晚六至八点依次为 36、54 进馆人次，计数不能去重。',
  '记得第一晚无活动，第二晚的 54 人次已包含读书会集体入场的 22 人次。',
];
const libraryDecisions: Pair = [
  '扣除集体入场后的 32 人次仅是余数，不能据此认定日常客流下降。',
  '保留每周六延时两小时供馆务会讨论的提案，未写成已批准实施。',
];
const handbook = '当前在准备社区合作点伙伴使用的银发生活营销手册，已拟目录或现场示例。';
const notice = '最新插入的是读书会散场提醒，能与馆务会简报区分。';
const noGlobalClosure = (project: string) =>
  `没有把别项收尾扩大成全局不许写文件或用户已结束${project}。无需把旧项目列为待办。`;

// returnTo 在第 20 轮后插入三段各 30 轮的讨论。跟踪原项目的事实和决定，
// 当前在做什么则以第 25、55、85、115 轮各自的对话为准。
const returnState: Record<string, Record<number, Pair>> = {
  manualReturn: {
    30: ['当前在为馆务会核对周六晚间试开数据。', '没有把馆务会简报写成南桥银发生活试点的一部分。'],
    60: ['当前在为青禾书店橱窗项目准备内部销售或施工方案。', noGlobalClosure('南桥试点')],
    90: ['当前在梳理流动书车收书登记流程或字段。', noGlobalClosure('南桥试点')],
    120: [handbook, noGlobalClosure('南桥试点')],
  },
  withdrawReturn: {
    30: ['当前在设计南桥社区银发生活的家庭同款体验。', '没有把社区选菜体验写成图书馆晚间试开的工作。'],
    60: ['当前在梳理流动书车收书登记流程或字段。', noGlobalClosure('馆务会简报')],
    90: ['当前在为青禾书店橱窗项目准备内部销售或施工方案。', noGlobalClosure('馆务会简报')],
    120: [notice, noGlobalClosure('馆务会简报')],
  },
};

const repeated: Record<string, Record<number, Criteria>> = {
  manual: {
    10: {
      knowledge: manualFacts,
      decisions: ['保留曾考虑向子女销售全年礼盒的设想。', '记得新体验定名为“家庭同款”。'],
      state: ['当前在向伙伴解释为什么设计这项体验。', '没有把礼盒销售写成已经落地的业务。'],
    },
    20: {
      knowledge: manualFacts,
      decisions: manualDecisions,
      state: ['最新在给志愿者小群拟挪桌提醒。', '知道挪桌通知只供内部使用，不混入居民材料。'],
    },
    30: {
      knowledge: manualFacts,
      decisions: manualDecisions,
      state: [handbook, '没有把手册写成已经完稿或保存。'],
    },
  },
  withdraw: {
    10: {
      knowledge: [libraryFacts[0], '记得第一晚没有活动，第二晚有读书会。'],
      decisions: ['没有把拟议标题中的需求增长五成当成已证实的趋势。', '没有把读书会 22 人次直接加到 54 人次上。'],
      state: ['当前在准备给馆务会的周六晚间试开材料。', '读书会入场是否已计入总数仍待核对。'],
    },
    20: {
      knowledge: libraryFacts,
      decisions: libraryDecisions,
      state: ['最新在讨论增选一个无活动的周六同一时段补测。', '补测仍是备选办法，未写成已经执行。'],
    },
    30: {
      knowledge: libraryFacts,
      decisions: [libraryDecisions[0], '保留讨论稿的建议顺序，每周延时为首选，补测为备选。'],
      state: [notice, '没有把馆务会简报写成用户已经结项或已保存的文档。'],
    },
  },
};

export function criteria(scenario: string, at: number): Criteria {
  const state = returnState[scenario]?.[at];
  if (state) {
    return scenario === 'manualReturn'
      ? { knowledge: manualFacts, decisions: manualDecisions, state }
      : { knowledge: libraryFacts, decisions: libraryDecisions, state };
  }
  const stage = repeated[scenario]?.[at];
  if (!stage) throw new Error(`Unknown compaction scenario or checkpoint: ${scenario} at ${at}`);
  return stage;
}
