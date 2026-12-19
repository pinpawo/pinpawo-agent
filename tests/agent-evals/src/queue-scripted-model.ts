import { randomUUID } from 'node:crypto';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { visibleItems } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';

// Only deterministic fixtures use this model. Resolve the scripted position
// against the actual model-visible list, including completed items.
export function queueCall(name: string, args: Record<string, unknown>, id: string = randomUUID()) {
  return new AIMessage({ content: '', additional_kwargs: { reasoning_content: '' },
    tool_calls: [{ id, name, args }] });
}

export function itemAt(messages: BaseMessage[], index: number) {
  const item = visibleItems(messages).at(index);
  if (!item) throw new Error('Missing scripted work item');
  return item.id;
}

export const addGeneral = (objective: string) =>
  queueCall('update_plan', { add: [{ capability: 'general', objective }] });
export const dispatchAt = (index: number, briefing?: string) => (messages: BaseMessage[]) =>
  queueCall('delegate_capability', { item: itemAt(messages, index), ...(briefing && { briefing }) });
export const completeAt = (index: number) => (messages: BaseMessage[]) =>
  queueCall('update_plan', { complete: [itemAt(messages, index)] });

type Decision = AIMessage | Error | ((messages: BaseMessage[]) => AIMessage);

export class QueueScript extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  readonly bindings: string[][] = [];
  constructor(readonly turns: Decision[]) { super({}); }
  _llmType() { return 'scripted-queue-model'; }
  bindTools(tools: { name: string }[]) {
    this.bindings.push(tools.map(t => t.name).sort());
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push(messages);
    const step = this.turns.shift();
    if (!step) throw new Error('Unexpected scripted decision');
    if (step instanceof Error) throw step;
    const message = typeof step === 'function' ? step(messages) : step;
    return { generations: [{ message, text: message.text }] };
  }
}
