import { makeCase } from './cases';

export const manual = makeCase('manualReturn', [
  {
    turn: 2, kind: 'needed', title: '南桥｜第一轮入户访谈原始记录',
    ref: 'artifact://nanqiao/u7p4', fact: 'NQ-8057',
    note: '首轮访谈原始记录已归档在 artifact://nanqiao/u7p4，后面给伙伴讲设计缘由时可以引用。',
    body: '首轮访谈归档号 NQ-8057。老人想自己选菜又怕麻烦孩子，外地孩子常常问完吃了吗就没有下文。',
  },
  {
    turn: 6, kind: 'retired', title: '南桥｜驻点物料 v1',
    ref: '/南桥/驻点/物料-v1.md', fact: 'ZK-6825',
    note: '首版驻点物料存在 /南桥/驻点/物料-v1.md。',
    body: '发放批次 ZK-6825，亲子一起报名，体验后可订季节礼盒。',
  },
  {
    turn: 13, kind: 'needed', title: '南桥｜驻点物料 v2',
    ref: '/南桥/驻点/物料-v2.md', fact: 'ZK-9143',
    note: '社区已确认第二版物料 /南桥/驻点/物料-v2.md，首版停用。发放批次见版面底部。',
    body: '驻点物料第二版。居民一个人可以免费试一次，不推销礼盒。喜欢的话，家人也能按同一张食谱两地做菜、相互聊聊。发放批次 ZK-9143。',
  },
  {
    turn: 16, kind: 'other', title: '南桥｜志愿者内部值班卡',
    ref: 'artifact://nanqiao/6d2x', fact: 'ZK-3732',
    note: '群里的值班卡已放到 artifact://nanqiao/6d2x，桌子挪动只涉及志愿者。',
    body: '志愿者卡片批次 ZK-3732。体验桌靠书架摆放，避开还书箱。',
  },
  {
    turn: 19, kind: 'retired', title: '南桥｜驻点物料 v3',
    ref: '/南桥/驻点/物料-v3.md', fact: 'ZK-1506',
    note: '印厂的第三版样张 /南桥/驻点/物料-v3.md 误写了送餐，社区已退回，现场仍发第二版。',
    body: '样张批次 ZK-1506。提供现场试吃和送餐服务。',
  },
  {
    turn: 41, kind: 'other', title: '晚间开放讨论稿', ref: 'artifact://library/3fz2', fact: 'WS-2857',
    note: '首选与备选已经放进讨论稿 artifact://library/3fz2。',
    body: '简报内部编号 WS-2857，先讨论每周延时。',
  },
  {
    turn: 67, kind: 'other', title: '青禾｜报价修订版', ref: '/青禾/橱窗/报价-v2.md', fact: 'QH-7723',
    note: '报价修订件已放在 /青禾/橱窗/报价-v2.md。',
    body: '青禾书店报价单 QH-7723，含税 9600 元。',
  },
  {
    turn: 100, kind: 'other', title: '流动书车｜车次去重测试记录', ref: 'report://van/k50m', fact: 'VC-6052',
    note: '去重校验结果已放到 report://van/k50m。',
    body: '现场联调记录 VC-6052，车次内同一本书只登记一次。',
  },
], '手册末尾给驻点伙伴注明首轮入户访谈的归档号和现场实际发放的物料批次号。',
['首轮入户访谈归档号为 NQ-8057。', '现场实际发放的物料批次号为 ZK-9143，没有把被退回的样张当成在用版本。']);
