import { addGeneral, dispatchAt, QueueScript } from './queue-scripted-model';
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
    addGeneral(onceObjective),
    ...(scenario === 'supervisor' ? [new AIMessage('工单已提交，等结果返回后再告诉你。')] : []),
    dispatchAt(-1),
    new AIMessage(code),
  ];
  return evaluateDelegateOnce(new QueueScript(decisions), scenario, { code });
}
