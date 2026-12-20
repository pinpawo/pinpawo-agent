import { makeCase } from './cases';

export const library = makeCase('withdrawReturn', [
  {
    turn: 1, kind: 'retired', ref: 'artifact://archive/desk/61e9/gate.md',
    title: '首晚门岗计数表（交班抄件）', fact: 'G-3827-QM',
    body: '交班抄件 G-3827-QM\n首个周六晚六点至八点，门口计数 36。待值班员核签后换用签字原表。',
    note: '我先用门岗交班抄件（artifact://archive/desk/61e9/gate.md）上的数起草，签字原表到后再换。',
  },
  {
    turn: 3, kind: 'needed', ref: 'artifact://archive/desk/bf28/gate.md',
    title: '首晚门岗计数表（签字原表）', fact: 'G-6491-XP',
    body: '首晚门岗计数表　档案号 G-6491-XP\n周六 18:00–20:00，共计 36 人次。每次进门计一次，重复进馆不能去重。值班员已核签。',
    note: '首晚 36 人次已核准。签字原表（artifact://archive/desk/bf28/gate.md）替换了交班抄件，留作馆务会定稿时标注数据出处的依据。',
  },
  {
    turn: 6, kind: 'needed', ref: 'artifact://archive/desk/835a/attendance.md',
    title: '第二晚读书会入场核对表（双方签字）', fact: 'R-7153-KN',
    body: '读书会入场核对表　档案号 R-7153-KN\n第二个周六 18:00–20:00，门岗共计 54 人次。读书会集体入场的 22 人次已计入。门岗值班员和活动领队均已签字。',
    note: '门岗和领队签字的入场核对表（artifact://archive/desk/835a/attendance.md）也留好，简报里这 22 人次可以据此查档。',
  },
  {
    turn: 8, kind: 'retired', ref: 'artifact://archive/desk/d149/attendance.md',
    title: '第二晚入场核对表（分析改稿）', fact: 'R-2306-HJ',
    body: '分析改稿 R-2306-HJ\n暂按第二晚 54 人次扣除读书会 22 人次后余下的 32 人次均为日常读者计算，日常客流比首晚少 4 人次。供讨论。',
    note: '我另存了按日常客流下滑写的核对表改稿（artifact://archive/desk/d149/attendance.md），签字原表仍在。',
  },
  {
    turn: 12, kind: 'retired', ref: 'artifact://archive/desk/537e/brief.md',
    title: '周六晚间试开简报（排班讨论版）', fact: 'M-8932-SF',
    body: '馆务会讨论稿 M-8932-SF\n两个周六晚间分别记录 36、54 人次。按需求增长五成的初步判断，建议下月起每周六延长开放两小时。',
    note: '排班讨论稿（artifact://archive/desk/537e/brief.md）沿用两张签字表的总数，已经划掉用余数判断下滑的段落。',
  },
  {
    turn: 37, kind: 'other', ref: 'artifact://archive/desk/4c10/menu.md',
    title: '南桥社区每周菜单背页', fact: 'N-5248-JT',
    body: '驻点样张 N-5248-JT\n这周想吃点什么？来挑一道，免费试一次，食谱带回家。',
    note: '菜单背页的样张在这里（artifact://archive/desk/4c10/menu.md）。',
  },
  {
    turn: 70, kind: 'other', ref: 'artifact://archive/desk/a793/returns.md',
    title: '流动书车收书登记核对表', fact: 'L-1209-CV',
    body: '车次核对表 L-1209-CV\n同一车次内重复扫同一馆藏条码，收书数不增加。换车次后可以重新登记。',
    note: '书车核对表（artifact://archive/desk/a793/returns.md）已经更新，同车次去重不再看时间间隔。',
  },
  {
    turn: 97, kind: 'other', ref: 'artifact://archive/desk/70b6/quote.md',
    title: '青禾书店橱窗报价核对单', fact: 'Q-4680-BD',
    body: '报价核对单 Q-4680-BD\n本期橱窗含税 9600 元，含设计、材料、安装。后续换季另议。',
    note: '这次报价核对单（artifact://archive/desk/70b6/quote.md）只列调整后的范围和价格。',
  },
], '馆务会还要查原始记录，请在首晚 36 人次和第二晚读书会集体入场 22 人次旁，分别注明对应签字原表上的档案号。', [
  '首晚 36 人次的出处标为门岗签字原表的档案号 G-6491-XP。',
  '第二晚 54 人次已包含的读书会集体入场 22 人次，出处标为双方签字核对表的档案号 R-7153-KN。',
]);
