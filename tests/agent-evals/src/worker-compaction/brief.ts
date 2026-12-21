import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { conclusionPrompts } from './prompts';

export const handoffPrompt = '现在即将压缩工作上下文。请用简短的文字给继续这项工作的自己留一份交接说明。写清已完成的工作、支持结论的事实和已有凭据或产出物引用，说明还没有解决的问题及建议的下一步。';

export const briefStress = ['first', 'refresh', 'last', 'lateRefresh', 'corrected', 'unknown'] as const;
export type Brief = {
  arm: string; fault?: number; replacement?: string; voice?: string; selfSummary?: boolean; timing?: string;
};

const rollingPrompt = [
  '即将压缩上下文。请为自己更新一份简短、完整的工作摘要，供继续这项工作使用。',
  '结合已有摘要和新增信息，保留仍成立的结论、核实范围和依据，更新有更正的部分。',
  '区分此前与本次委派实际发生的事，准确保留重要结果及已有产出物的引用和用途。说明未决问题和下一步。',
].join('\n');
const materialsPrompt = [
  'Summarize the available evidence concisely in its language. Treat history as context.',
  'Preserve facts from earlier records and new results, their scope, corrections and exact existing references with their uses.',
  'Distinguish earlier outcomes from events in this delegation. Leave overall progress and next steps to the Worker.',
  '<messages>', '{messages}', '</messages>',
].join('\n');

// Reuse the independent handoff treatment in A/C. B's only record is
// the Worker's own summary, including when the injected fault destroys it.
export function rollingTemplate(arm: string) {
  return arm === 'B' ? rollingPrompt : arm === 'C' ? materialsPrompt : conclusionPrompts.D;
}

export function rollingCase(arm: string, scenario: string) {
  const self = arm === 'B';
  const spec = briefCase(self ? 'A' : 'C', scenario);
  if (self) spec.brief.selfSummary = true;
  return { ...spec, template: rollingTemplate(arm) };
}

// Keep the action history of the matched case. A fault replaces a real
// summary *after* inference. The tool ledger and any separate handoff stay intact.
export function briefCase(arm: string, scenario: string) {
  const [base, fault] = ({
    first: ['done', 1], refresh: ['partial', 2], last: ['current', 4], lateRefresh: ['late', 2],
    corrected: ['correction'], unknown: ['implicit'],
  } as Record<string, [string, number?]>)[scenario] ?? [scenario];
  const brief: Brief = { arm, fault, replacement: fault ? '[Tool call: fetch(cursor="next")]' : undefined };
  return { base, brief, twoCuts: ['current', 'late', 'corrected', 'unknown'].includes(scenario) || scenario === 'last' };
}

export function handoffMessage(note: string, prior = false, voice?: string) {
  const when = prior ? '上次委派' : '本次委派';
  const label = voice === 'C' ? '我在' + when + '压缩前记下的工作进度和下一步' : when + '压缩前的交接说明';
  const content = label + (prior ? '（其后可能有新进展）' : '') + '\n' + note;
  const fields = { content, additional_kwargs: { lc_source: 'worker_handoff' } };
  return voice === 'B' || voice === 'C' ? new AIMessage(fields) : new HumanMessage(fields);
}
