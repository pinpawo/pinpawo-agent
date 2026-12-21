import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { SUBAGENT_GOVERNING_PROMPT } from '../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt';
import { rollingCase, rollingTemplate } from './brief';

const baseline = rollingTemplate('B');
const scopeNote = '下面是本次委派进行中写下的工作摘要。压缩前后是同一次委派，摘要中的“本次”仍指当前委派，其中提到的此前委派仍属历史。';
const concise = SUBAGENT_GOVERNING_PROMPT
  .replace(', and verify results enough to support your conclusions', '')
  .replace(' with its key evidence', '');

export function timingTemplate(arm: string) {
  return arm === 'B' ? baseline.replace('区分此前与本次委派实际发生的事，', '') : baseline;
}

export function timingCase(arm: string, scenario: string) {
  const spec = rollingCase('B', scenario);
  return { ...spec, brief: { ...spec.brief, timing: arm }, template: timingTemplate(arm) };
}

export function timingPrefix(arm: string) {
  return arm === 'D' ? concise : SUBAGENT_GOVERNING_PROMPT;
}

export function timingSystem(system: SystemMessage) {
  if (!system.text.startsWith(SUBAGENT_GOVERNING_PROMPT)) throw new Error('Unexpected Worker instructions');
  return new SystemMessage(concise + system.text.slice(SUBAGENT_GOVERNING_PROMPT.length));
}

// Render only before the active delegation's own record. The inherited
// record already has separate boundaries around it on the first pass.
export function scopeMarker() {
  return new HumanMessage({ content: scopeNote, additional_kwargs: { lc_source: 'eval_delegation_scope' } });
}
