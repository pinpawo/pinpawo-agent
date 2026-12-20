// All four prompt arms use the original B execution policy. Undefined asks
// the installed LangChain middleware for its actual default template.
const focus = [
  'Summarize the work concisely in its language so the current delegation can continue.',
  'Use the task and briefing to distinguish the purpose of this delegation from the wider goal.',
  'Preserve confirmed facts, progress, changes and what remains unresolved. Treat history as context.',
];
const template = (...instructions: string[]) => [...focus, ...instructions, '<messages>', '{messages}', '</messages>'].join('\n');

export const summaryPrompts = {
  A: undefined,
  B: template(),
  C: template('For important details you omit, keep the most useful existing tool output references exactly as given and say what each helps recover.'),
  D: template(
    'Keep the exact existing references for relevant tool outputs, what each produced or changed, and what it applies to.',
    'For results that cannot be looked up again, retain the original facts needed to use them. Distinguish earlier outcomes from actions in this delegation.',
  ),
};
export type Variant = keyof typeof summaryPrompts;
export const variants = Object.keys(summaryPrompts) as Variant[];
