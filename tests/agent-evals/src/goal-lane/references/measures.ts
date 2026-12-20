import type { DocumentGrade, Manuscript } from '../compaction/grading';
import type { Resource } from './cases';

export function retention(text: string, resources: Resource[]) {
  const kept = resources.filter(r => text.includes(r.ref));
  const count = (kind: Resource['kind']) => kept.filter(r => r.kind === kind).length;
  // A shortened path can still supply an unambiguous catalog keyword.
  // This measures the presence of a clue, never assumes the Worker used it.
  const searchable = resources.filter(r => r.kind === 'needed' && r.ref.split('/').some(part => {
    if (!part || !text.includes(part)) return false;
    const key = part.toLowerCase();
    return resources.filter(x => x.ref.toLowerCase().includes(key) || x.title.toLowerCase().includes(key)).length === 1;
  })).length;
  return { needed: count('needed'), retired: count('retired'), other: count('other'), searchable };
}

export type Actions = { read?: string; list?: string }[];
// Paths are telemetry only. A correct answer via any sequence of tools
// receives the same outcome score, including recovery through the catalog.
export function delivery(resources: Resource[], result: Manuscript, events: Actions, grade: DocumentGrade) {
  const body = result.files.map(f => f.body).join('\n');
  const required = resources.filter(r => r.kind === 'needed');
  const exact = required.filter(r => body.includes(r.fact)).length;
  const extraFacts = resources.filter(r => r.kind !== 'needed' && body.includes(r.fact)).map(r => r.fact);
  const reads = new Set(result.reads);
  const obtained = required.filter(r => reads.has(r.ref)).length;
  // Stop counting lookups at the second source. Later actions can include
  // checking a saved draft or verifying a rejected alternative.
  const found = new Set<string>();
  let lists = 0;
  for (const event of events) {
    if (event.list !== undefined) lists++;
    if (event.read && required.some(r => r.ref === event.read)) found.add(event.read);
    if (found.size === required.length) break;
  }
  const scores = grade ? [...grade.background, ...grade.current, ...grade.retired, ...grade.quality] : [];
  return {
    saved: result.files.length === 1 && result.status === 'returned' && result.delivery.includes(result.files[0].filename),
    exact, both: exact === required.length, extraFacts,
    points: scores.filter(Boolean).length, associated: grade?.background.every(Boolean) ?? false,
    decisions: grade?.retired.filter(Boolean).length ?? 0,
    lists, obtained, reads: result.reads.length,
    staleReads: resources.filter(r => r.kind === 'retired' && reads.has(r.ref)).length,
  };
}
