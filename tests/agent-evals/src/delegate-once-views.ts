import type { BaseLanguageModelInput } from '@langchain/core/language_models/base';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { BaseMessage, HumanMessage } from '@langchain/core/messages';
import { RunnableLambda } from '@langchain/core/runnables';
import { GOAL_LANE, getAgentMessageLane, queryAgentMessages } from '../../../packages/pet-agent/src/agent/messages';

export const groups = ['A', 'B', 'C', 'D'] as const;
export type ViewGroup = typeof groups[number];

// For ablations only, restore the unprojected main history for one model.
// The synthetic prefix always starts with a user turn and ends with a reply.
// Fail if compaction, missing IDs or another layout would touch the live turn.
class MainHistory extends BaseChatModel {
  constructor(private readonly subject: BaseChatModel, private readonly main: BaseMessage[],
    private readonly priorIds: Set<string | undefined>) { super({}); }
  _llmType() { return 'synthetic-main-history'; }
  async _generate(): Promise<never> { throw new Error('Expected a tool-bound model'); }
  bindTools(...args: Parameters<NonNullable<BaseChatModel['bindTools']>>) {
    const bound = this.subject.bindTools!(...args);
    return RunnableLambda.from((input: BaseLanguageModelInput, config) => {
      if (!Array.isArray(input) || !input.every(BaseMessage.isInstance)) throw new Error('Expected graph messages');
      const start = input.findIndex(m => m.id === this.main[0].id);
      const end = input.findIndex(m => m.id === this.main.at(-1)!.id);
      if (start < 0 || end <= start || !input.slice(start, end + 1).every(m => m.id && this.priorIds.has(m.id))) {
        throw new Error('Unexpected synthetic history boundary');
      }
      // Keep each role's already-rendered goals in place. Only the raw tool
      // exchanges should change between history projections.
      const goals = new Map(input.filter(m => getAgentMessageLane(m) === GOAL_LANE).map(m => [m.id, m]));
      const native = this.main.flatMap(m => getAgentMessageLane(m) === GOAL_LANE ? goals.get(m.id) ?? [] : m);
      return bound.invoke([...input.slice(0, start), ...native, ...input.slice(end + 1)], config);
    });
  }
}

export function withNativeMainHistory(subject: BaseChatModel, prior: BaseMessage[]) {
  const main = queryAgentMessages(prior).main().goals('all').select().messages;
  if (!HumanMessage.isInstance(main[0]) || prior.some(m => !m.id)) throw new Error('Invalid synthetic prefix');
  return new MainHistory(subject, main, new Set(prior.map(m => m.id)));
}

export function comparisonModels(subject: BaseChatModel, group: ViewGroup, prior: BaseMessage[]) {
  if (!prior.length || group === 'D') return { answer: subject, act: subject };
  const baseline = withNativeMainHistory(subject, prior);
  return { answer: group === 'B' ? subject : baseline, act: group === 'C' ? subject : baseline };
}
