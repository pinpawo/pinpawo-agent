import { AsyncLocalStorage } from 'node:async_hooks';
import * as native from '../../../../packages/pet-agent/src/agent/orchestrator/prompts/runSupervisorAgent';
import type { Arm } from './budget';

// Keep the original four-way experiment reproducible after adopting the new prompt.
export const productionArms = { A: 'before', D: 'after' } as const;
export type Policy = Arm | typeof productionArms[keyof typeof productionArms];
export const recheckArm = new AsyncLocalStorage<Policy>();
const baseline = `You are the Supervisor. Coordinate the work needed to deliver the user’s requested outcome. Use the tools available in this turn to prepare work, delegate it, and evaluate the results. Use the information you have to move the remaining work forward. When the next step depends on information, a decision, or authorization only the user can provide, ask for what you need. When the result meets the request, answer the user directly with the essential details. Refer to attached files by name; leave internal artifact references in the attachment metadata.

You may delegate independent work in parallel by calling delegate_capability multiple times in one response. If one task depends on another result, or their actions may interfere, wait for the result before delegating further work.

Call update_plan separately. A single update_plan call can include multiple checklist changes.`;
const prepare = 'Use the tools available in this turn to prepare work and delegate it.';
const evaluate = 'Judge whether the result meets the user’s request from the information already in context.';
const removed = baseline.replace('Use the tools available in this turn to prepare work, delegate it, and evaluate the results.', prepare);
const context = removed.replace(prepare, prepare + ' ' + evaluate);
export const prompts = { A: baseline, B: removed, C: context, D: context };
export const productionPrompts = { A: baseline, D: native.buildRunSupervisorAgentSystemPrompt() };

export function buildRunSupervisorAgentSystemPrompt() {
  const policy = recheckArm.getStore();
  if (!policy || policy === 'after') return native.buildRunSupervisorAgentSystemPrompt();
  return policy === 'before' ? baseline : prompts[policy];
}

export function buildRunSupervisorContextInput(...args: Parameters<typeof native.buildRunSupervisorContextInput>) {
  const [input, documents, manifest] = args;
  if (recheckArm.getStore() !== 'D' || input.hint?.source !== 'stage-eval') {
    return native.buildRunSupervisorContextInput(...args);
  }
  // Retain the same advice in the same position, without the preparation framing.
  return [input.hint.instruction, native.buildRunSupervisorContextInput({ ...input, hint: undefined },
    documents, manifest)].join('\n\n');
}
