// Only the eval loader redirects Worker execution and system prompt composition here.
import assert from 'node:assert/strict';
import { composeSystemPrompt as compose, createSystemPromptMiddleware as middleware }
  from '../../../../packages/pet-agent/src/prompts/systemPrompt';
import { createSubagent as run } from '../../../../packages/pet-agent/src/subagent/createSubagent';
import { governing, historyView, nativeHistory, viewArm } from './worker-view';

export { resolveSystemPromptSections }
  from '../../../../packages/pet-agent/src/prompts/systemPrompt';

// Match the frozen replay inputs: an unwrapped role before Host and Capability
// sections. Actual model calls and frozen replays use the same layout.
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

export const createSubagent: typeof run = input => {
  const arm = viewArm.getStore() ?? 'A';
  if (!input.delegation || nativeHistory(arm)) return run(input);
  const { modelHistory, briefing } = input.delegation;
  const rendered = historyView([...modelHistory, briefing], arm, input.messages);
  return run({ ...input, delegation: { ...input.delegation, modelHistory: rendered.slice(0, -1) } });
};
