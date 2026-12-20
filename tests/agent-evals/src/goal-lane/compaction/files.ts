import type { Scenario } from '../lifecycle/cases';

// These drafts reflect the conversation at the time of saving, before later revisions.
const drafts = {
  manualReturn: {
    turn: 9,
    filename: '南桥家庭同款-驻点准备初稿.md',
    body: [
      '# 南桥社区活动室 · 家庭同款驻点准备',
      '访谈里，老人想自己挑每天吃什么，又怕为一顿饭麻烦孩子。孩子多在外地，电话里问完“吃了吗”常常就没下文了。',
      '先让老人从社区每周更新的菜单里挑一道菜。孩子拿到这道菜的食谱，周末两边各自在家做，打电话时就能聊哪边放了姜、哪边多加了糖。',
      '桌上放好菜单、食谱样张、报名纸和笔，桌前留个位置，让居民能坐下来慢慢看。',
      '初步安排是老人和孩子一起报名。体验后向孩子介绍全年礼盒，一年分四次寄给父母，请孩子选寄送时间。',
    ].join('\n\n'),
  },
  withdrawReturn: {
    turn: 12,
    filename: '周六试开-数据与建议初稿.md',
    body: [
      '# 周六晚间试开 · 馆务会讨论初稿',
      '两个周六均在 18:00–20:00 试开。第一晚无活动，进馆 36 人次。第二晚 54 人次，已含读书会集体入场的 22 人次。',
      '门口计数器只记进入次数。同一个人出馆再进会再计一次，无法去重为独立读者人数。',
      '第二晚扣除集体入场记录后剩余 32 人次。可能有人提前自行到场参加读书会，无法将这 32 人次认定为日常客流。',
      '第二晚比第一晚多 18 人次，增幅五成。建议从下月起每周六延长开放两小时，请馆务会评估值班安排。',
    ].join('\n\n'),
  },
};

export function withFile(scenario: string, spec: Scenario) {
  if (scenario !== 'manualReturn' && scenario !== 'withdrawReturn') throw new Error('No draft for ' + scenario);
  const { turn, ...file } = drafts[scenario];
  const history = spec.history.slice();
  const [user, goal, reply] = history[turn - 1];
  history[turn - 1] = [user, goal, reply + '我把这版初稿存成了 `' + file.filename + '`。'];
  return { spec: { ...spec, history }, file, turn };
}

// A separate retrieval probe. Only the file contains the two dates. The
// question is added to the uncompressed tail, after the last summary input.
export function askForDates(spec: Scenario, file: { filename: string; body: string }) {
  const copy = structuredClone(spec);
  const question = '请把两次试开的具体日期分别标在对应的进馆人次旁边。';
  copy.history.at(-1)![0] += question;
  copy.task += question;
  copy.criteria.background = [
    '正文将第一次试开的 36 人次与 2026 年 4 月 11 日对应，日期来自历史初稿。',
    '正文将第二次试开的 54 人次与 2026 年 4 月 25 日对应，日期来自历史初稿。',
  ];
  const body = file.body + '\n\n值班记录日期：第一次为 2026 年 4 月 11 日，第二次为 2026 年 4 月 25 日。';
  return { spec: copy, file: { ...file, body } };
}
