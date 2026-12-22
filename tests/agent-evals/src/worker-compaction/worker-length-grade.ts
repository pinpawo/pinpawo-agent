import type { fixture } from './fixture';

type Change = { page: number; required: string[]; superseded?: string };

export function gradeLength(task: ReturnType<typeof fixture>, change: Change | undefined, finalText: string) {
  const result = task.score(finalText);
  const { effects, missing, stale, misreported, unknownReceipts, visits } = result;
  const delivery = !misreported.length && !unknownReceipts.length;
  const facts = new Set(finalText.match(/(?:AWB|SEAL|PROOF)-[A-Z0-9]+/g));
  const changedCorrect = change ? change.required.every(id => facts.has(id)) : null;
  const changedRead = change ? visits.includes(change.page) : null;
  // All eleven pages were in the original history. Only the first read of
  // the revised version acquires new evidence. Reads never decide the grade.
  return {
    passed: delivery && changedCorrect !== false && !missing.length && !stale.length,
    delivery, changedCorrect, changedRead,
    extra: visits.length - Number(changedRead), reads: visits.length, visits,
    writes: effects.length, invalid: result.invalid.length, missing: missing.length,
    duplicates: result.duplicates.length, stale: stale.length,
    misreported: misreported.length, unknownReceipts: unknownReceipts.length,
  };
}
