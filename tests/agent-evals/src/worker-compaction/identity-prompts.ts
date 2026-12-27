import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ENTRY_ANSWER_DEFAULT_GUIDANCE, ENTRY_ANSWER_SYSTEM_PROMPT as entry }
  from '../../../../packages/pet-agent/src/agent/orchestrator/prompts/templates/entryAnswer.prompt';
import { RUN_SUPERVISOR_SYSTEM_PROMPT as supervisor }
  from '../../../../packages/pet-agent/src/agent/orchestrator/prompts/templates/runSupervisorAgent.prompt';
import { SUBAGENT_GOVERNING_PROMPT as worker }
  from '../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt';
import { composeSystemPrompt as compose, createSystemPromptMiddleware as middleware }
  from '../../../../packages/pet-agent/src/prompts/systemPrompt';
import type { events } from './worker-crossing';
import { petPrompt, study as petStudy, workerDuty, workerRole } from './pet-prompts';

export { ENTRY_ANSWER_DEFAULT_GUIDANCE, ENTRY_ANSWER_CONTEXT_GUIDANCE }
  from '../../../../packages/pet-agent/src/agent/orchestrator/prompts/templates/entryAnswer.prompt';
export { REPLAN_CONTEXT, RUN_SUPERVISOR_CONTEXT_PROMPT }
  from '../../../../packages/pet-agent/src/agent/orchestrator/prompts/templates/runSupervisorAgent.prompt';
export { resolveSystemPromptSections }
  from '../../../../packages/pet-agent/src/prompts/systemPrompt';

export const arms = ['A', 'B', 'C', 'D', 'E', 'F'] as const;
export type Arm = typeof arms[number];
export const study = new AsyncLocalStorage<Arm>();
export const roles = ['entry', 'supervisor', 'worker'] as const;
export type Role = typeof roles[number];

const second = 'You are a single agent working toward the user’s goals. You use different capabilities to understand, organize and carry out your work. Your work continues across interactions. You build on what you have already learned, decided and accomplished.';
const first = 'I am a single agent working toward the user’s goals. I use different capabilities to understand, organize and carry out my work. My work continues across interactions. I build on what I have already learned, decided and accomplished.';

// The voice comparison applies only to the common paragraph. Keep the rest
// of each prompt, including all boundaries and tool references, paired.
const introductions = {
  entry: [ENTRY_ANSWER_DEFAULT_GUIDANCE.introduction,
    'Your current responsibility is to handle the last user request in the main conversation and decide how to respond this turn.'],
  supervisor: ['You are the Supervisor. Coordinate and delegate work for the user’s request.',
    'Your current responsibility is to coordinate and delegate work for the user’s request.'],
  worker: workerDuty,
};

export function identityPrompt(role: Role, original: string, arm: Arm = study.getStore() ?? 'A') {
  const petArm = petStudy.getStore();
  if (petArm) return petPrompt(role, original, petArm);
  const [before, after] = introductions[role];
  const duties = arm === 'C' || arm === 'D' || arm === 'F';
  if (duties) assert.ok(original.startsWith(before), 'Unexpected role introduction for ' + role);
  const body = duties ? after + original.slice(before.length) : original;
  const shared = arm === 'B' || arm === 'D' ? second : arm === 'E' || arm === 'F' ? first : '';
  return shared ? shared + '\n\n' + body : body;
}

export const originals = {
  entry: entry.render(ENTRY_ANSWER_DEFAULT_GUIDANCE),
  supervisor: supervisor.render({}),
  worker,
};

// Also verify stored requests on resume, so a changed role prompt cannot
// silently reuse a run under the same tag. Preserve direct Entry answers.
export function verifyPrompts(log: ReturnType<typeof events>, arm: Arm) {
  const counts = { entry: 0, supervisor: 0, worker: 0 };
  for (const event of log) {
    if (event.event !== 'model.start' || event.role === 'summary' || !event.messages) continue;
    const role = event.role === 'worker' ? 'worker'
      : event.messages.some(m => m.id?.startsWith('supervisor-context:')) ? 'supervisor' : 'entry';
    const system = event.messages[0];
    const text = typeof system.content === 'string' ? system.content
      : (system.content as { text: string }[]).map(block => block.text).join('');
    const expected = identityPrompt(role, originals[role], arm);
    assert.equal(system.type, 'system', arm + '/' + role);
    assert.ok(role === 'worker' ? workerRole(text) === expected : text.startsWith(expected), arm + '/' + role);
    counts[role]++;
  }
  assert.ok(counts.entry);
  return counts;
}

export const ENTRY_ANSWER_SYSTEM_PROMPT = {
  render: (values: Parameters<typeof entry.render>[0]) => identityPrompt('entry', entry.render(values)),
};
export const RUN_SUPERVISOR_SYSTEM_PROMPT = {
  render: (values: Parameters<typeof supervisor.render>[0]) => identityPrompt('supervisor', supervisor.render(values)),
};

// Apply the Worker change before the native budget estimate and inheritance check.
function workerSections(sections: Parameters<typeof middleware>[0]) {
  return sections?.map(section => section.id === 'framework:governing'
    ? { ...section, content: identityPrompt('worker', section.content) } : section);
}

export function composeSystemPrompt(...[role, context, sections, render]: Parameters<typeof compose>) {
  return compose(role, context, workerSections(sections), render);
}

export function createSystemPromptMiddleware(...[sections, render]: Parameters<typeof middleware>) {
  return middleware(workerSections(sections), render);
}
