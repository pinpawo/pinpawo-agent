import { z } from 'zod';

// Separate field instances keep provider-facing JSON schemas self-contained.
const text = () => z.string().trim().min(1);
const id = () => z.string().min(1);
export const MAX_OBJECTIVE_CHARS = 120;
const fields = () => z.object({
  capability: text().max(200),
  objective: text().max(MAX_OBJECTIVE_CHARS),
}).strict();
export const workItemInputSchema = fields();
export const storedItem = fields().extend({ id: id(), status: z.enum(['pending', 'completed', 'superseded']) });
const snapshotSchema = z.object({ idPrefix: text(), items: z.array(storedItem) }).strict();

export const workQueueChangeSchema = z.object({
  add: z.array(fields()).optional(),
  update: z.array(fields().partial().extend({ id: id() })).optional(),
  complete: z.array(id()).optional(),
  remove: z.array(id()).optional(),
}).strict();

export type WorkItem = Readonly<z.infer<typeof storedItem>>;
export type WorkQueueChange = z.infer<typeof workQueueChangeSchema>;
export type WorkQueueSnapshot = z.infer<typeof snapshotSchema>;

export interface WorkQueue {
  list(): readonly WorkItem[];
  get(id: string): WorkItem | undefined;
  select(id: string): WorkItem;
  dispatch<T>(id: string, handoff: (item: WorkItem) => T | Promise<T>): Promise<T>;
  apply(change: WorkQueueChange): readonly WorkItem[];
  snapshot(): WorkQueueSnapshot;
}

export class WorkQueueError extends Error {}

/** The prefix identifies items across snapshots. The caller decides what work to keep. */
export function createWorkQueue(source: string | WorkQueueSnapshot): WorkQueue {
  const { idPrefix, items: initial } = snapshotSchema.parse(
    typeof source === 'string' ? { idPrefix: source, items: [] } : source,
  );
  const itemId = (serial: number) => `${idPrefix}-${serial}`;
  // Snapshots keep every item in creation order, including superseded items.
  initial.forEach((item, index) => {
    if (item.id !== itemId(index + 1)) throw new WorkQueueError(`Invalid item ID ${item.id}.`);
  });
  let items = initial;
  const inFlight = new Set<WorkItem>();

  function list() {
    return items.filter(item => item.status !== 'superseded').map(item => ({ ...item }));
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
    const { add = [], update = [], remove = [], complete = [] } = workQueueChangeSchema.parse(input);
    // Resolve every edit against the original snapshot before publishing.
    const edits = new Map<string, WorkItem>();
    function edit(target: string, changes: Partial<WorkItem>) {
      if (edits.has(target)) throw new WorkQueueError(`Multiple edits to ${target}.`);
      const item = pending(target);
      if ([...inFlight].some(entry => entry.id === target)) {
        throw new WorkQueueError(`Delegation for ${target} is still in progress.`);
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
    for (const draft of add) {
      next.push({ ...draft, id: itemId(next.length + 1), status: 'pending' });
    }
    items = next;
    return list();
  }

  return {
    list,
    get: target => {
      const item = items.find(entry => entry.id === target);
      return item && { ...item };
    },
    select: target => ({ ...pending(target) }),
    dispatch,
    apply,
    snapshot: () => ({ idPrefix, items: items.map(item => ({ ...item })) }),
  };
}
