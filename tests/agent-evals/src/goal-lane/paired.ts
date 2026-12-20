import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { call, complete, desks, dispatch, Issuer, Script } from '../queue-root-fixture';
import { codes } from '../current-work/cases';
import { scenarios } from './cases';

// A separate exposure test. Both arms start the last boundary with identical
// completed permits, pending items, user words and an accepted bare continuation.
export function pairedModels(name: string, live: BaseChatModel) {
  if (!['chain', 'extra', 'revise'].includes(name)) throw new Error('Unsupported paired case');
  const [first, second] = scenarios[name];
  const add = (...names: string[]) => call('update_plan', {
    add: names.map(capability => ({ capability, objective: '签发 P-417 ' + desks[capability] + '放行凭证一张' })),
  });
  const replies: string[] = [];
  class Reporter extends Script {
    override async _generate(messages: BaseMessage[]) {
      const response = await super._generate(messages);
      if (response.generations[0].message.tool_calls?.length) return response;
      const code = messages.flatMap(m => codes(m.text)).at(-1);
      if (!code) throw new Error('No visible permit');
      const text = desks[replies.length ? second.issue[0] : first.issue[0]] + '已办好，编号 ' + code;
      replies.push(text);
      return { generations: [{ text, message: new AIMessage(text) }] };
    }
  }
  const finish = (desk: string) => [dispatch(desk), complete(desk), new AIMessage('')];
  const acknowledge = '好，已记下改道要求。';
  const answer = new Script([
    call('plan_request', { goal: first.request }),
    name === 'chain' ? call('continue') : name === 'extra'
      ? call('delegate_once', { objective: '本次只补办 P-417 的西仓凭证一张，只报西仓完整编号。' })
      : new AIMessage(acknowledge),
  ]);
  const act = new Reporter([add('north', 'east', 'south'), ...finish('north'),
    ...(name === 'revise' ? [] : name === 'chain' ? finish('east') : [add('west'), ...finish('west')])]);
  // The real compaction node still decides which records leave Root. Reuse
  // user words and actual prior receipts, without the oracle's last-turn answer.
  class Summary extends Script {
    override async _generate() {
      const text = ['P-417 工作记录', first.request, replies[0], second.request, replies[1] ?? acknowledge].join('\n');
      return { generations: [{ text, message: new AIMessage(text) }] };
    }
  }
  return {
    setup: { answer, act, subagent: new Issuer() },
    final: { answer: new Script([call('continue')]), act: live, subagent: live, observe: new Summary([]) },
  };
}
