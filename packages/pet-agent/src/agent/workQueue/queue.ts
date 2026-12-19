import { z } from 'zod';

// Separate field instances keep provider-facing JSON schemas self-contained.
const text = () => z.string().trim().min(1);
const id = () => z.string().min(1);
const fields = () => z.object({ capability: text(), objective: text() }).strict();
const storedItem = fields().extend({ id: id(), status: z.enum(['pending', 'completed', 'superseded']) });
const snapshotSchema = z.object({ scope: text(), items: z.array(storedItem) }).strict();

export const workQueueChangeSchema = z.object({
  add: z.array(fields()).optional(),
  update: z.array(fields().partial().extend({ id: id() })).optional(),
  complete: z.array(id()).optional(),
  remove: z.array(id()).optional(),
  move: z.object({ id: id(), before: id().optional() }).strict().optional(),
}).strict();

export type WorkItem = Readonly<z.infer<typeof storedItem>>;
export type WorkQueueChange = z.infer<typeof workQueueChangeSchema>;
export type WorkQueueSnapshot = z.infer<typeof snapshotSchema>;
export type ExecutionEvidence = 'none' | 'attempted' | 'delivered';
export type WorkView = WorkItem & { readonly execution: ExecutionEvidence };

export interface WorkQueue {
  list(): readonly WorkView[];
  get(id: string): WorkItem | undefined;
  select(id: string): WorkItem;
  dispatch<T>(id: string, handoff: (item: WorkItem) => T | Promise<T>): Promise<T>;
  apply(change: WorkQueueChange): readonly WorkView[];
  snapshot(): WorkQueueSnapshot;
}

export class WorkQueueError extends Error {}

/** The owner supplies a unique scope per queue and reads the latest execution
 * evidence for each ID. Only the ordered items and their status are stored. */
export function createWorkQueue(
  source: string | WorkQueueSnapshot,
  evidence: (id: string) => ExecutionEvidence,
): WorkQueue {
  const { scope, items: initial } = snapshotSchema.parse(
    typeof source === 'string' ? { scope: source, items: [] } : source,
  );
  const itemId = (serial: number) => `${scope}-${serial}`;
  // Removed items stay in the snapshot. Reordering and restoration therefore
  // preserve the identity of every item and cannot recycle an old receipt.
  const expected = new Set(initial.map((_, index) => itemId(index + 1)));
  for (const item of initial) {
    if (!expected.delete(item.id)) throw new WorkQueueError(`Invalid or duplicate item ID ${item.id}.`);
  }
  let items = initial;
  const inFlight = new Set<WorkItem>();

  function view(entries: readonly WorkItem[]) {
    return entries.filter(item => item.status !== 'superseded')
      .map(item => ({ ...item, execution: evidence(item.id) }));
  }

  function pending(target: string) {
    const item = items.find(entry => entry.id === target);
    if (item?.status !== 'pending') throw new WorkQueueError(`No pending item with ID ${target}.`);
    return item;
  }

  // Each invocation holds its own snapshot, even for the same target.
  async function dispatch<T>(target: string, handoff: (item: WorkItem) => T | Promise<T>): Promise<T> {
    const item = Object.freeze({ ...pending(target) });
    inFlight.add(item);
    try {
      return await handoff(item);
    } finally {
      inFlight.delete(item);
    }
  }

  function apply(input: WorkQueueChange) {
    const { add = [], update = [], remove = [], complete = [], move } = workQueueChangeSchema.parse(input);
    // Resolve edits against the original snapshot. Publish only after every
    // edit, reference and delivery check succeeds.
    const edits = new Map<string, WorkItem>();
    function edit(target: string, changes: Partial<WorkItem>) {
      if (edits.has(target)) throw new WorkQueueError(`Multiple edits to ${target}.`);
      const item = pending(target);
      if ([...inFlight].some(entry => entry.id === target)) {
        throw new WorkQueueError(`Delegation for ${target} is still in progress.`);
      }
      if (changes.status === 'completed' && evidence(target) !== 'delivered') {
        throw new WorkQueueError(`No delivery for ${target}.`);
      }
      if (!changes.status && evidence(target) !== 'none') {
        throw new WorkQueueError(`Work already attempted for ${target}. Replace it with remove and add.`);
      }
      edits.set(target, { ...item, ...changes });
    }
    for (const { id, capability, objective } of update) {
      if (capability === undefined && objective === undefined) throw new WorkQueueError(`Empty update for ${id}.`);
      edit(id, { ...(capability && { capability }), ...(objective && { objective }) });
    }
    for (const target of complete) edit(target, { status: 'completed' });
    for (const target of remove) edit(target, { status: 'superseded' });
    const next = items.map(item => edits.get(item.id) ?? item);
    if (move) {
      const moving = next.find(item => item.id === move.id);
      if (moving?.status !== 'pending') throw new WorkQueueError(`Cannot move ${move.id}.`);
      next.splice(next.indexOf(moving), 1);
      const index = move.before === undefined ? next.length
        : next.findIndex(item => item.id === move.before && item.status !== 'superseded');
      if (index < 0) throw new WorkQueueError(`Invalid move destination ${move.before}.`);
      next.splice(index, 0, moving);
    }
    for (const draft of add) {
      const id = itemId(next.length + 1);
      if (evidence(id) !== 'none') throw new WorkQueueError(`Stale queue. Evidence already exists for ${id}.`);
      next.push({ ...draft, id, status: 'pending' });
    }
    const result = view(next);
    items = next;
    return result;
  }

  return {
    list: () => view(items),
    get: target => {
      const item = items.find(entry => entry.id === target);
      return item && { ...item };
    },
    select: target => ({ ...pending(target) }),
    dispatch,
    apply,
    snapshot: () => ({ scope, items: items.map(item => ({ ...item })) }),
  };
}
