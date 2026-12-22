// Only createSubagent resolves these two imports here, only in the eval process.
import { composeSystemPrompt as compose } from '../../../../packages/pet-agent/src/prompts/systemPrompt';
import { createDelegationContinuation as native } from '../../../../packages/pet-agent/src/subagent/continuation';
import { historyView, minimal, shortRole, viewArm } from './worker-view';

export { createSystemPromptMiddleware, resolveSystemPromptSections, validateSystemPromptSections }
  from '../../../../packages/pet-agent/src/prompts/systemPrompt';
export { readSubagentMessages } from '../../../../packages/pet-agent/src/subagent/continuation';

export function composeSystemPrompt(...[role, context, sections]: Parameters<typeof compose>) {
  const arm = viewArm.getStore();
  return compose(role, context, arm && shortRole(arm) ? sections?.map(section =>
    section.id === 'framework:governing' ? { ...section, content: minimal } : section) : sections);
}

export function createDelegationContinuation(...[input, ids, fits]: Parameters<typeof native>) {
  const arm = viewArm.getStore() ?? 'A';
  if (arm === 'A' || arm === 'B') return native(input, ids, fits);
  const render = (messages: Parameters<typeof fits>[0]) => historyView(messages, arm, input.messages);
  const continuation = native(input, ids, messages => fits(render(messages)));
  if (!continuation) return;
  const wrap = continuation.modelInput.wrapModelCall!;
  continuation.modelInput.wrapModelCall = (request, handler) =>
    wrap(request, next => handler({ ...next, messages: render(next.messages) }));
  return continuation;
}
