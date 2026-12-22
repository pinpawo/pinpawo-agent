import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { getAgentMessageDelegationId, getAgentMessageMetadata, toolProtocolSafeMessages }
  from '../../../../packages/pet-agent/src/agent/messages';
import { isDelegationBriefingMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing';
import { renderExecutionHistory } from '../../../../packages/pet-agent/src/agent/orchestrator/messageViews/executionHistory';
import { SUBAGENT_GOVERNING_PROMPT } from '../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt';

export const arms = ['A', 'B', 'C', 'D'] as const;
// The prompt-only experiments all use the unmodified history.
export const roleArms = ['production', 'task', 'background', 'progress'] as const;
export const boundaryArms = ['fields', 'scope'] as const;
export const finishArms = ['finish', 'local'] as const;
export const upstreamArms = ['production', 'noUpstream'] as const;
type RoleArm = typeof roleArms[number] | typeof boundaryArms[number] | typeof finishArms[number]
  | typeof upstreamArms[number];
export type ViewArm = typeof arms[number] | 'D-results' | RoleArm;
export const viewArm = new AsyncLocalStorage<ViewArm>();
export const minimal = 'Complete the task and report the result accurately.';
const assignment = 'Complete only the work specified by the current task and briefing.';
const fields = 'Complete only the work specified by the current <task> and <briefing>.';
const background = 'The broader request and earlier work provide context. They do not expand the current task.';
const evidence = 'Use prior results while they still apply. Revisit what has changed, conflicts, or lacks support.';
const scope = 'New information can change your conclusions. Only the current assignment determines which actions you may take.';
const report = 'Report the result accurately.';
const finish = 'Stop when the current task is done, even if the broader request is unfinished.';
// Retain the local execution and reporting guidance as a separate control.
// No upstream roles, planning, or transport details are included.
const local = [
  'Complete the current task defined in <task> and <briefing>.',
  '',
  '## Task boundary',
  '- The user’s overall goal and constraints are background. <task> defines the boundary of your work.',
  '- Combine <task> and <briefing> to do the work, and do not expand into later tasks.',
  '- Build on existing results and do not repeat work already confirmed.',
  '- Stop when the current task is done or cannot continue, even if the broader goal is unfinished.',
  '',
  '## Execution result',
  '- Use the available tools as the task requires, and verify results enough to support your conclusions.',
  '- The final reply delivers the result of the current task with its key evidence. If the task is unfinished, state the progress so far, the blockers and what remains.',
  '- When a finding relies on a file you read, cite the relevant path and line range in your final reply (e.g. RELEASE.md:12–18).',
  '- Write the final reply in the output language the user explicitly asked for, otherwise in the language of the request.',
].join('\n');
// A deletion-only ablation. Fail before running the study if a future edit
// makes a deletion ambiguous or turns the two arms into the same prompt.
function withoutUpstreamReferences(prompt: string) {
  for (const phrase of [
    ' of the current plan item',
    ' the Supervisor',
    '; follow-up work beyond the task is decided by the main flow',
  ]) {
    assert.equal(prompt.split(phrase).length, 2, 'Review the upstream ablation against the current prompt');
    prompt = prompt.replace(phrase, '');
  }
  return prompt;
}

export const rolePrompts = {
  production: SUBAGENT_GOVERNING_PROMPT,
  get noUpstream() { return withoutUpstreamReferences(SUBAGENT_GOVERNING_PROMPT); },
  task: [assignment, report].join(' '),
  background: [assignment, background, report].join(' '),
  progress: [assignment, background, evidence, report].join(' '),
  fields: [fields, background, report].join(' '),
  scope: [fields, background, scope, report].join(' '),
  finish: [fields, background, finish, report].join(' '),
  local,
};

export const isRoleArm = (arm: ViewArm): arm is RoleArm => Object.hasOwn(rolePrompts, arm);
export const governing = (arm: ViewArm) => isRoleArm(arm) ? rolePrompts[arm]
  : arm === 'A' || arm === 'C' ? SUBAGENT_GOVERNING_PROMPT : minimal;
export const nativeHistory = (arm: ViewArm) => arm === 'A' || arm === 'B' || isRoleArm(arm);

/** Only hide the private copy when the same delivery is already in the public view. */
function publicDeliveries(messages: BaseMessage[], canonical: BaseMessage[]) {
  const visibleIds = new Set(messages.flatMap(m => m.id ? [m.id] : []));
  const deliveries = new Map<string, string>();
  for (const m of canonical) {
    if (!ToolMessage.isInstance(m) || m.name !== 'delegate_capability' || !m.id || !visibleIds.has(m.id)) continue;
    const delivery = JSON.parse(m.text).delivery;
    if (delivery) deliveries.set(delivery.scope.delegationId, delivery.text);
  }
  return deliveries;
}

/** Apply before the budget check and again for rendering. Never change the stored state. */
export function historyView(messages: BaseMessage[], arm: ViewArm, canonical = messages) {
  if (nativeHistory(arm)) return messages;
  const boundary = messages.findIndex(isDelegationBriefingMessage);
  assert.ok(boundary >= 0, 'Missing current Worker assignment');
  const previous = messages.slice(0, boundary);
  const published = publicDeliveries(previous, canonical);
  const visible = previous.filter(m => {
    const owner = getAgentMessageDelegationId(m);
    return !(owner && AIMessage.isInstance(m) && !m.tool_calls?.length && published.get(owner) === m.text);
  }).map((m, index, all) => {
    if (getAgentMessageMetadata(m).source !== 'worker_summary') return m;
    const later = index + 1 < all.length ? '\n\nRecords after that summary follow.' : '';
    return new HumanMessage({ id: m.id, additional_kwargs: m.additional_kwargs,
      content: 'Earlier snapshot at the time of summarization.\n' + m.text + later });
  });
  // Extra diagnostic only. Keep public outcomes but omit old dispatch arguments.
  if (arm === 'D-results') {
    // Root's in-flight dispatch is still pending here. Use the same protocol
    // filter as the native model boundary, and never silently drop a receipt.
    const projection = renderExecutionHistory(toolProtocolSafeMessages(visible));
    assert.equal(projection.unpaired.length, 0, 'Historical dispatch lost its result');
    assert.deepEqual(projection.projected.map(p => p.receipt.id),
      visible.filter(m => ToolMessage.isInstance(m) && m.name === 'delegate_capability').map(m => m.id));
    return [...projection.messages, ...messages.slice(boundary)];
  }
  return [...visible, ...messages.slice(boundary)];
}

export function replayView(messages: BaseMessage[], arm: ViewArm) {
  const [role, ...rest] = messages;
  assert.ok(SystemMessage.isInstance(role) && role.text.startsWith(SUBAGENT_GOVERNING_PROMPT),
    'Replay requires the captured production role');
  const prompt = governing(arm);
  const system = prompt === SUBAGENT_GOVERNING_PROMPT ? role : new SystemMessage({ id: role.id,
    content: prompt + role.text.slice(SUBAGENT_GOVERNING_PROMPT.length) });
  return [system, ...historyView(rest, arm)];
}
