import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ENTRY_ANSWER_CONTEXT_GUIDANCE, ENTRY_ANSWER_SYSTEM_PROMPT as entry }
  from '../../../../packages/pet-agent/src/agent/orchestrator/prompts/templates/entryAnswer.prompt';
import { RUN_SUPERVISOR_SYSTEM_PROMPT as supervisor }
  from '../../../../packages/pet-agent/src/agent/orchestrator/prompts/templates/runSupervisorAgent.prompt';
import { SUBAGENT_GOVERNING_PROMPT as worker }
  from '../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt';
import { resolveSystemPromptSections } from '../../../../packages/pet-agent/src/prompts/systemPrompt';
import { escapeXmlAttribute } from '../../../../packages/pet-agent/src/prompts/xml';
import type { AgentRuntimeContext } from '../../../../packages/pet-agent/src/runtime/context';
import type { events } from './worker-crossing';

export const arms = ['A', 'B', 'C', 'D'] as const;
export type Arm = typeof arms[number];
export const study = new AsyncLocalStorage<Arm>();

const originals = { entry: entry.render(ENTRY_ANSWER_CONTEXT_GUIDANCE), supervisor: supervisor.render({}), worker };
type Role = keyof typeof originals;
// Vary the role label alone. Keep all three Supervisor duties in every arm.
export const supervisorDuty: [string, string] = [
  'You are the Supervisor.',
  'Your current responsibility is to supervise the work.',
];
export const workerDuty: [string, string] = [
  '完成最新 <delegation_briefing> 中属于本次委派的工作。',
  '你当前的职责是完成最新 <delegation_briefing> 中属于本次委派的工作。',
];
const duties: Record<Role, [string, string]> = {
  entry: ['You handle the last user request as the current Agent and decide how to respond this turn.',
    'Your current responsibility is to handle the last user request and decide how to respond this turn.'],
  supervisor: supervisorDuty,
  worker: workerDuty,
};

export function workerRole(text: string) {
  const parts = text.split('<section id="framework:governing">\n');
  const end = '\n</section>';
  assert.equal(parts.length, 2, 'Expected a single Worker governing section');
  assert.ok(parts[1].endsWith(end), 'Expected Worker instructions last');
  return parts[1].slice(0, -end.length);
}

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
  const workerHost = sections.map(({ id, content }) =>
    `<section id="${escapeXmlAttribute(id)}">\n${content}\n</section>`).join('\n\n');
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
    const expected = petPrompt(role, originals[role], arm);
    assert.equal(system.type, 'system', label);
    if (role === 'worker') {
      assert.ok(text.startsWith(workerHost), label + ' missing Worker Host context');
      assert.ok(workerRole(text) === expected, label);
    } else {
      assert.ok(text.startsWith(expected) && text.includes(host), label);
    }
    counts[role]++;
  }
  assert.ok(counts.entry);
  return counts;
}
