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

export const scenarios: Record<string, Scenario> = {
  manual, audience, product, withdraw,
  manualReturn: returnTo(manual, '南桥社区银发生活试点', [withdraw, audience, product]),
  withdrawReturn: returnTo(withdraw, '图书馆周六晚间开放简报', [manual, product, audience]),
};
