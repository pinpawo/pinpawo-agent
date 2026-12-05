export type SupervisorEvalGrade = {
  passed: boolean;
  score: 0 | 1 | 2 | 3;
  max: 3;
  reasons: string[];
};

export function gradeSupervisorEval({ outcome, progress = false, critical = [], process = [], missing = [] }: {
  outcome: boolean;
  progress?: boolean;
  critical?: readonly string[];
  process?: readonly string[];
  missing?: readonly string[];
}): SupervisorEvalGrade {
  const score = critical.length ? 0 : outcome ? (process.length ? 2 : 3) : progress ? 1 : 0;
  const reasons = [...critical, ...(!outcome ? missing : []), ...process];
  if (!reasons.length) {
    reasons.push(score === 3 ? 'The scenario outcome, state, and required flow matched.'
      : score === 1 ? 'Useful progress did not complete the scenario.' : 'No useful progress was verified.');
  }
  return { passed: score === 3, score, max: 3, reasons };
}
