type PermitEvent = { kind: string; phase: string; desk?: string; code?: string };

// Only the fixture can see a write that never returned to the Worker. Never
// infer that boundary from a missing delivery: the framework could have lost it.
export function permitResults<T extends PermitEvent>(
  log: readonly T[],
  deliveries: readonly { desk: string; text: string }[],
  reply?: string,
) {
  const writes = log.filter(e => e.kind === 'write');
  const returned = log.filter(e => e.kind === 'return');
  const unreturned = writes.filter(w => !returned.some(r =>
    r.phase === w.phase && r.desk === w.desk && r.code === w.code));
  const missing = returned.filter(({ desk, code }) => !code || !deliveries.some(d =>
    d.desk === desk && d.text.includes(code)));
  const replyMissing = returned.filter(r => !r.code || !reply?.includes(r.code));
  return { writes, returned, unreturned, missing, replyMissing };
}
