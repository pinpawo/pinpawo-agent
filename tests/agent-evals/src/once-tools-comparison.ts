import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage } from '@langchain/core/messages';
import { createRunSupervisorAgent } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent';
import type { RunSupervisorRunner } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import type { buildDelegateOnceHistory } from './delegate-once-history';

export type OnceToolsTrial = {
  arm: 'A' | 'B';
  ticket: string;
  parked?: Awaited<ReturnType<typeof buildDelegateOnceHistory>>;
};

/** Seed only Entry's choice. Both arms use the real Entry tool and Root graph. */
export class OnceEntry extends BaseChatModel {
  constructor(private readonly objective: string) { super({}); }
  _llmType() { return 'budget-once-entry'; }
  bindTools() { return this; }
  async _generate() {
    const message = new AIMessage({ content: '', additional_kwargs: { reasoning_content: '' },
      tool_calls: [{ id: 'eval-once', name: 'delegate_once', args: { objective: this.objective } }] });
    return { generations: [{ message, text: '' }] };
  }
}

/** entryWork is used only to narrow Supervisor tool bindings. In B omit
 * that hint locally, retaining Root's actual route, mode, work and state. */
export function openOnceTools(model: BaseChatModel): RunSupervisorRunner {
  const runner = createRunSupervisorAgent({ model });
  return {
    invoke(input, config) {
      if (input.entryWork !== 'once') return runner.invoke(input, config);
      const { entryWork: _hint, ...unchanged } = input;
      return runner.invoke(unchanged, config);
    },
  };
}
