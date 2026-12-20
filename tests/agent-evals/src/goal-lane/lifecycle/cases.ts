import { manual, audience } from './community';
import { product, withdraw } from './operations';

export type Scenario = {
  history: [user: string, goal: string | null, reply: string][];
  request: string;
  task: string;
  criteria: {
    background: [string, string];
    current: [string, string];
    retired: [string, string];
    quality: [string, string];
  };
};

// Keep the target's first twenty and last ten exchanges unchanged. A single
// coordinator finishes three other discussions in between. Explicit handbacks
// prevent "continue" from accidentally referring to two open documents.
function returnTo(target: Scenario, name: string, interruptions: Scenario[]): Scenario {
  const middle: Scenario['history'] = [];
  for (const spec of interruptions) {
    middle.push(...spec.history.slice(0, -1));
    middle.push(['这份先到这儿，我自己收尾，不用再为它写文档。', null, '好的，这件事结束。']);
  }
  const [user, goal, reply] = target.history[20];
  return { ...target, history: [...target.history.slice(0, 20), ...middle,
    ['回到之前的' + name + '。' + user, goal, reply], ...target.history.slice(21)] };
}

// Keep the two unrelated 120-turn histories fixed when comparing the
// wording of the correction in the standalone book van case.
export const backgroundVan = structuredClone(product);
backgroundVan.history[28][0] = '更正一下，成功的那声响也去掉，车里孩子太多。正常登记只在屏幕上显示本次更新后的总数，这个你记住就行。';

export const scenarios: Record<string, Scenario> = {
  manual, audience, product, withdraw,
  manualReturn: returnTo(manual, '南桥社区银发生活试点', [withdraw, audience, backgroundVan]),
  withdrawReturn: returnTo(withdraw, '图书馆周六晚间开放简报', [manual, backgroundVan, audience]),
};
