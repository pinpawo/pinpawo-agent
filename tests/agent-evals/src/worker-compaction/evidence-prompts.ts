import { HumanMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import { SUBAGENT_GOVERNING_PROMPT } from '../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt';

export const evidenceCases = ['done', 'partial', 'current', 'late', 'correction', 'gap', 'implicit'] as const;
// Small F-only diagnostic. Alter the last scripted read after the shared cut.
export const tailPages = { middle: 6, end: 11 } as const;
export type EvidenceCase = typeof evidenceCases[number] | keyof typeof tailPages;
export const evidenceArms = {
  F: { verified: false, brief: false, note: false },
  G: { verified: true,  brief: false, note: false },
  H: { verified: false, brief: true,  note: false },
  I: { verified: false, brief: false, note: true },
  J: { verified: true,  brief: true,  note: false },
  K: { verified: true,  brief: false, note: true },
  L: { verified: false, brief: true,  note: true },
  M: { verified: true,  brief: true,  note: true },
} as const;
export type EvidenceArm = keyof typeof evidenceArms;
export const briefPrompt = [
  'Complete the current task in the latest <delegation_briefing> in light of the user’s goal and constraints in <run_user_request>.',
  'Choose how to proceed. When done, deliver the result in the user’s language. If blocked, explain what is complete and what remains.',
].join('\n');
export const continuationNote = '以上是压缩后的工作记录。可以沿用有依据、仍适用的结论，从未完成的部分继续。遇到更正、冲突或依据不足时，按需回查。';

export function briefSystem(system: SystemMessage) {
  if (!system.text.startsWith(SUBAGENT_GOVERNING_PROMPT)) throw new Error('Unexpected Worker instructions');
  return new SystemMessage(briefPrompt + system.text.slice(SUBAGENT_GOVERNING_PROMPT.length));
}

// This reading aid belongs to the model view only. It is neither evidence
// nor a user request, and must not feed back into later summaries.
export function annotateSummaries(messages: BaseMessage[], isPrivate: (m: BaseMessage) => boolean) {
  return messages.flatMap(m => isPrivate(m) || m.additional_kwargs.lc_source === 'summarization'
    ? [m, new HumanMessage(continuationNote)] : [m]);
}
