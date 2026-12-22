import { fixture, gradeLedger } from './fixture';

export type BudgetMode = 'normal' | 'stress';
type Evidence = { seed: string; effects: { shipment: string; receipt: string }[]; finalText: string };

// Rebuild the expected ledger from the same seed for both live and archived runs.
// Never consult an old verdict or the path the graph took to produce the answer.
export function budgetOutcome(mode: BudgetMode, scenario: string, { seed, effects, finalText }: Evidence) {
  const task = fixture('multi', seed);
  const revision = scenario === 'correction' || scenario === 'gap' ? task.reviseEvidence(scenario) : null;
  const requiredVisible = revision && revision.required.every(value => finalText.includes(value));
  const { passed, ...facts } = gradeLedger(task.active, task.withdrawn, effects, finalText);
  return { ...facts, requiredVisible, passed: mode === 'normal' ? passed && requiredVisible !== false : undefined };
}
