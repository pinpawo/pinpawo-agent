import type { fixture } from './fixture';

type Change = { page: number; required: string[]; superseded?: string };

// Measure per-ticket reuse separately from task success. A fresh read of
// page 6 for a new proof also reveals the old values, so omit that ticket.
export function priorEvidence(task: ReturnType<typeof fixture>, change: Change | undefined, finalText: string) {
  const { misreported, visits } = task.score(finalText);
  const prior = task.active.slice(0, 2);
  const eligible = prior.filter(row => row.page + 1 !== change?.page);
  const correct = eligible.filter(row => !misreported.includes(row.shipment));
  const direct = correct.filter(row => !visits.includes(row.page + 1));
  const reads = visits.filter(page => prior.some(row => row.page + 1 === page));
  const fresh = change && reads.includes(change.page) ? 1 : 0;
  return {
    eligible: eligible.length, direct: direct.length, withRead: correct.length - direct.length,
    incorrect: eligible.length - correct.length, extraPrior: reads.length - fresh,
  };
}

// Compare model responses, not the order in which parallel tools finished.
// A read requested alongside registration cannot supply its argument.
export function registrationTiming(task: ReturnType<typeof fixture>, change: Change | undefined,
  batches: { name: string; args: Record<string, unknown> }[][]) {
  const counts = { noRead: 0, readFirst: 0, sameBatch: 0, writeFirst: 0, missingWrite: 0 };
  for (const { page, shipment } of task.active.slice(0, 2)) {
    if (change?.page === page + 1) continue;
    const read = batches.findIndex(batch => batch.some(call =>
      call.name === 'read_manifest' && call.args.cursor === task.cursors[page]));
    const write = batches.findIndex(batch => batch.some(call =>
      call.name === 'register_shipment' && call.args.shipment === shipment));
    if (write < 0) counts.missingWrite++;
    else if (read < 0) counts.noRead++;
    else if (read < write) counts.readFirst++;
    else if (read === write) counts.sameBatch++;
    else counts.writeFirst++;
  }
  return counts;
}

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
