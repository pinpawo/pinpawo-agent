import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ENTRY_ANSWER_CONTEXT_GUIDANCE, ENTRY_ANSWER_SYSTEM_PROMPT as entry }
  from '../../../../packages/pet-agent/src/agent/orchestrator/prompts/templates/entryAnswer.prompt';
import { RUN_SUPERVISOR_SYSTEM_PROMPT as supervisor }
  from '../../../../packages/pet-agent/src/agent/orchestrator/prompts/templates/runSupervisorAgent.prompt';
import { SUBAGENT_GOVERNING_PROMPT as worker }
  from '../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt';
import { resolveSystemPromptSections } from '../../../../packages/pet-agent/src/prompts/systemPrompt';
import type { AgentRuntimeContext } from '../../../../packages/pet-agent/src/runtime/context';
import type { events } from './worker-crossing';

export const arms = ['A', 'B', 'C', 'D'] as const;
export type Arm = typeof arms[number];
export const study = new AsyncLocalStorage<Arm>();

const originals = { entry: entry.render(ENTRY_ANSWER_CONTEXT_GUIDANCE), supervisor: supervisor.render({}), worker };
type Role = keyof typeof originals;
const duties: Record<Role, [string, string]> = {
  entry: ['You handle the last user request as the current Agent and decide how to respond this turn.',
    'Your current responsibility is to handle the last user request and decide how to respond this turn.'],
  supervisor: ['You are the Supervisor. Coordinate and delegate work for the user’s request.',
    'Your current responsibility is to coordinate and delegate work for the user’s request.'],
  worker: ['You are a Capability task executor. Complete the current task defined in the latest <delegation_briefing>.',
    'Your current responsibility is to complete the current task defined in the latest <delegation_briefing>.'],
};

const identity = 'You are the Pet described in PET.md. You continue your own work toward the user’s goal as you switch responsibilities and use different capabilities.';
const sources = 'Distinguish what the user asked for, what you planned, and what the evidence shows actually happened. A correction changes only the facts or requirements it addresses.';

export function petPrompt(role: Role, original: string, arm: Arm) {
  const [before, after] = duties[role];
  const unified = arm === 'B' || arm === 'D';
  const attribution = arm === 'C' || arm === 'D';
  if (unified) assert.ok(original.startsWith(before), 'Unexpected Host introduction for ' + role);
  return [unified && identity, attribution && sources, unified ? after + original.slice(before.length) : original]
    .filter(Boolean).join('\n\n');
}

// Check the payloads received by the models, including across checkpoint turns.
// A direct answer needs neither a Supervisor nor a Worker request.
export function verifyPrompts(log: ReturnType<typeof events>, arm: Arm, context: AgentRuntimeContext) {
  const sections = resolveSystemPromptSections(context);
  for (const id of ['pet:document', 'host:runtime-environment']) {
    assert.ok(sections.some(section => section.id === id), 'Missing ' + id);
  }
  const host = sections.map(section => section.content).join('\n\n');
  const counts = { entry: 0, supervisor: 0, worker: 0 };
  for (const event of log) {
    if (event.event !== 'model.start' || event.role === 'summary') continue;
    assert.ok(event.messages?.length);
    const role = event.role === 'worker' ? 'worker'
      : event.messages.some(m => m.id?.startsWith('supervisor-context:')) ? 'supervisor' : 'entry';
    const system = event.messages[0];
    const text = typeof system.content === 'string' ? system.content
      : (system.content as { text: string }[]).map(block => block.text).join('');
    const label = arm + '/' + role + '/' + event.seq;
    assert.ok(system.type === 'system' && text.startsWith(petPrompt(role, originals[role], arm)), label);
    assert.ok(text.includes(host), label + ' missing Host context');
    counts[role]++;
  }
  assert.ok(counts.entry);
  return counts;
}
