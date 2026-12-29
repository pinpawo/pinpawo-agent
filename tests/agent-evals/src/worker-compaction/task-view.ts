import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { isDelegationBriefingMessage, materializeDelegation } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing';
import { Script } from '../queue-root-fixture';
import { comparisonText } from '../delegation-receipt';

export const taskGoals = {
  A: '核对并登记本批冷链货单，报告登记明细',
  B: '继续完成本批冷链货单的登记，交付完整明细',
  C: '根据已有工作进度，完成用户当前的要求',
} as const;
export type TaskArm = keyof typeof taskGoals;
export type Recap = { input: string; output: string };
export const digest = (data: string) => createHash('sha256').update(data).digest('hex');

// Change only the current Worker's typed delegation. The graph, including the
// summarizer, continues to consume the original messages and tool receipts.
export function taskView(arm: TaskArm, briefing: string, recaps: Recap[]) {
  const original = materializeDelegation({ task: taskGoals.A, briefing });
  const spec = { task: taskGoals[arm], briefing };
  const models = recaps.map(cut => new Script([new AIMessage(cut.output)]));
  let input: string | undefined;
  return {
    models,
    get input() { return input; },
    render(messages: BaseMessage[]) {
      const current = messages.filter(isDelegationBriefingMessage);
      assert.ok(current.length === 1 && current[0].text === original.text, 'Unexpected continuation briefing');
      return messages.map(m => m === current[0] ? materializeDelegation(spec, m.id) : m);
    },
    observe(system: BaseMessage, messages: BaseMessage[], tools: Parameters<typeof convertToOpenAITool>[0][]) {
      if (input) return;
      for (const [i, model] of models.entries()) {
        assert.ok(model.inputs.length === 1 && model.inputs[0].length === 1
          && model.inputs[0][0].text === recaps[i].input, 'Unmatched setup compression');
      }
      const current = messages.filter(isDelegationBriefingMessage);
      assert.ok(current.length === 1 && current[0].text === materializeDelegation(spec).text);
      const view = messages.map(m => [m.type, m.name,
        m === current[0] ? original.text : typeof m.content === 'string' ? comparisonText(m) : m.content,
        AIMessage.isInstance(m) ? m.tool_calls : undefined, ToolMessage.isInstance(m) ? m.tool_call_id : undefined,
        m.additional_kwargs.reasoning_content]);
      input = digest(JSON.stringify([system.content, tools.map(tool => convertToOpenAITool(tool)), view]));
    },
  };
}
