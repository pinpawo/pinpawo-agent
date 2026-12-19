import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { SystemMessage, type BaseMessage } from '@langchain/core/messages';

export type Arm = 'A' | 'B' | 'C';

const serial = [
  'A delegation transfers control to a Worker. Issue one delegate_capability call per response and wait for the result before delegating again.',
  'Call update_plan separately. A single update_plan call can include multiple checklist changes.',
];

// Run A/B on the baseline tree and C on the production implementation.
// Only the historical serial control B changes any model input.
export function supervisorModel(model: BaseChatModel, arm: Arm): BaseChatModel {
  if (arm !== 'B') return model;
  const bind: NonNullable<BaseChatModel['bindTools']> = (tools, options) => {
    const bound = model.bindTools!(tools, options);
    return new Proxy(bound, {
      get(base, property) {
        if (property !== 'invoke') return Reflect.get(base, property, base);
        return async (history: BaseMessage[], config: Parameters<typeof bound.invoke>[1]) => {
          const [system, ...messages] = history;
          if (!SystemMessage.isInstance(system)) throw new Error('Missing Supervisor system message');
          const instructions = new SystemMessage({
            ...system, content: [system.text, ...serial].join('\n\n'),
          });
          return bound.invoke([instructions, ...messages], config);
        };
      },
    });
  };
  return new Proxy(model, {
    get(base, property) {
      return property === 'bindTools' ? bind : Reflect.get(base, property, base);
    },
  });
}
