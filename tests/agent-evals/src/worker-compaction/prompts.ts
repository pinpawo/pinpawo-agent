// All four prompt arms use the original B execution policy. Undefined asks
// the installed LangChain middleware for its actual default template.
const focus = [
  'Summarize the work concisely in its language so the current delegation can continue.',
  'Use the task and briefing to distinguish the purpose of this delegation from the wider goal.',
  'Preserve confirmed facts, progress, changes and what remains unresolved. Treat history as context.',
];
const template = (...instructions: string[]) => [...focus, ...instructions, '<messages>', '{messages}', '</messages>'].join('\n');
const results = (condition: string, ...extra: string[]) => template(
  'Keep the exact existing references for relevant tool outputs, what each produced or changed, and what it applies to.',
  `For results${condition}, retain the original facts needed to use them. Distinguish earlier outcomes from actions in this delegation.`,
  ...extra,
);

export const summaryPrompts = {
  A: undefined,
  B: template(),
  C: template('For important details you omit, keep the most useful existing tool output references exactly as given and say what each helps recover.'),
  D: results(' that cannot be looked up again'),
};
export type Variant = keyof typeof summaryPrompts;
export const variants = Object.keys(summaryPrompts) as Variant[];

export const factPrompts = { original: summaryPrompts.D, direct: results('') };
export type FactArm = keyof typeof factPrompts;
export const factArms = Object.keys(factPrompts) as FactArm[];

const verified = 'For checks already made, preserve the scope covered, the conclusions and the evidence for them. Keep gaps and corrections distinct from confirmed findings.';
export const verifiedPrompt = results('', verified);

// Same text-only history in each arm. The extra instruction addresses the
// scope of evidence across cuts, without directing the Worker's next action.
const scope = 'For each part of the task, carry forward what prior evidence still establishes. Distinguish an unfinished recheck from a gap in the underlying work.';
export const conclusionPrompts = {
  B: factPrompts.direct,
  C: verifiedPrompt,
  D: results('', verified, scope),
};

const openQuestions = 'In light of the original task and the latest instructions, state what remains unresolved and why. Keep changes and missing evidence distinct from optional next steps.';
export const openQuestionsPrompt = results('', verified, scope, openQuestions);
export const applicabilityPrompt = results('', verified, scope, openQuestions,
  'Relate conclusions to the questions and versions actually examined. Preserve what still holds after a change, distinguishing evidence of absence from a question not examined.');
