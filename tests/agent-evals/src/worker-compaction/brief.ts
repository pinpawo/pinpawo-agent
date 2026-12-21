import { AIMessage, HumanMessage } from '@langchain/core/messages';

export const handoffPrompt = '现在即将压缩工作上下文。请用简短的文字给继续这项工作的自己留一份交接说明。写清已完成的工作、支持结论的事实和已有凭据或产出物引用，说明还没有解决的问题及建议的下一步。';

export const briefStress = ['first', 'refresh', 'last', 'lateRefresh', 'corrected', 'unknown'] as const;
export type Brief = { arm: string; fault?: number; replacement?: string; voice?: string };

// Keep the action history of the matched case. A fault replaces a real
// summary *after* inference. Neither the handoff nor the tool ledger is edited.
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
