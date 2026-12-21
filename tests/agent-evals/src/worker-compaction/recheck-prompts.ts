import { AsyncLocalStorage } from 'node:async_hooks';
import * as native from '../../../../packages/pet-agent/src/agent/orchestrator/prompts/runSupervisorAgent';
import type { Arm } from './budget';

export const recheckArm = new AsyncLocalStorage<Arm>();
const baseline = native.buildRunSupervisorAgentSystemPrompt();
const prepare = 'Use the tools available in this turn to prepare work and delegate it.';
const evaluate = 'Judge whether the result meets the user’s request from the information already in context.';
const removed = baseline.replace('Use the tools available in this turn to prepare work, delegate it, and evaluate the results.', prepare);
if (removed === baseline) throw new Error('Supervisor prompt changed, revisit the comparison');
const context = removed.replace(prepare, prepare + ' ' + evaluate);
export const prompts = { A: baseline, B: removed, C: context, D: context };

export function buildRunSupervisorAgentSystemPrompt() {
  return prompts[recheckArm.getStore() ?? 'A'];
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
