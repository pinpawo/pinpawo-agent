// Only createSubagent resolves these two imports here, only in the eval process.
import assert from 'node:assert/strict';
import { composeSystemPrompt as compose, createSystemPromptMiddleware as middleware }
  from '../../../../packages/pet-agent/src/prompts/systemPrompt';
import { createDelegationContinuation as native } from '../../../../packages/pet-agent/src/subagent/continuation';
import { governing, historyView, nativeHistory, viewArm } from './worker-view';

export { resolveSystemPromptSections }
  from '../../../../packages/pet-agent/src/prompts/systemPrompt';
export { readSubagentMessages } from '../../../../packages/pet-agent/src/subagent/continuation';

// Match the frozen replay inputs: an unwrapped role before Host and Capability
// sections. Use the same layout for inheritance checks and actual model calls.
export function composeSystemPrompt(...[role, context, sections]: Parameters<typeof compose>) {
  assert.equal(sections?.at(-1)?.id, 'framework:governing');
  return compose(role.concat(governing(viewArm.getStore() ?? 'A')), context, sections?.slice(0, -1));
}

export function createSystemPromptMiddleware(...[sections]: Parameters<typeof middleware>) {
  const base = middleware(sections);
  return {
    ...base,
    wrapModelCall: (request, handler) => handler({
      ...request,
      systemMessage: composeSystemPrompt(request.systemMessage, request.runtime.context, sections),
    }),
  } satisfies typeof base;
}

export function createDelegationContinuation(...[input, ids, fits]: Parameters<typeof native>) {
  const arm = viewArm.getStore() ?? 'A';
  if (nativeHistory(arm)) return native(input, ids, fits);
  const render = (messages: Parameters<typeof fits>[0]) => historyView(messages, arm, input.messages);
  const continuation = native(input, ids, messages => fits(render(messages)));
  if (!continuation) return;
  const wrap = continuation.modelInput.wrapModelCall!;
  continuation.modelInput.wrapModelCall = (request, handler) =>
    wrap(request, next => handler({ ...next, messages: render(next.messages) }));
  return continuation;
}
