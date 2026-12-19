import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage } from '@langchain/core/messages';
import { onceObjective } from './delegate-once-fixture';
import { evaluateDelegateOnce } from './delegate-once';

export const replayCases = ['recovery', 'supervisor'] as const;

// Recordings are synthetic. Leave a valid next decision available if the graph
// challenges the premature reply instead of ending the turn.
export function replayDelegateOnce(scenario: typeof replayCases[number]) {
  const code = 'LOT-F7AE409B';
  const call = (name: string, args: Record<string, unknown> = {}) => new AIMessage({
    content: '', tool_calls: [{ name, args, id: `replay-${name}` }],
  });
  const decisions = [
    ...(scenario === 'recovery' ? [
      new AIMessage('这个工具不可用，暂时无法核对。'),
      call('delegate_once', { objective: onceObjective }),
    ] : []),
    call('submit_work', { source: 'independent', capability: 'general', objective: onceObjective }),
    ...(scenario === 'supervisor' ? [new AIMessage('工单已提交，等结果返回后再告诉你。')] : []),
    call('delegate_capability'),
    new AIMessage(code),
  ];
  class Replay extends BaseChatModel {
    _llmType() { return 'once-replay'; }
    bindTools() { return this; }
    async _generate() {
      const message = decisions.shift();
      if (!message) throw new Error('Unexpected decision after replay');
      return { generations: [{ message, text: message.text }] };
    }
  }
  return evaluateDelegateOnce(new Replay({}), scenario, { code });
}
