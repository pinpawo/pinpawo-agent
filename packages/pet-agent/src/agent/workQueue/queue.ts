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
export const workItemSerialSchema = z.number().int().positive().safe();
export const workQueueSnapshotSchema = z.object({
  idPrefix: text(),
  items: z.array(storedItem),
  // Dense snapshots imply items.length + 1. A pruned tail cannot be inferred from the remaining IDs.
  nextSerial: workItemSerialSchema.optional(),
}).strict();

export const workQueueChangeSchema = z.object({
  add: z.array(fields()).optional(),
  update: z.array(fields().partial().extend({ id: id() })).optional(),
  complete: z.array(id()).optional(),
  remove: z.array(id()).optional(),
}).strict();

export type WorkItem = Readonly<z.infer<typeof storedItem>>;
export type WorkQueueChange = z.infer<typeof workQueueChangeSchema>;
export type WorkQueueSnapshot = z.infer<typeof workQueueSnapshotSchema>;

export interface WorkQueue {
  list(): readonly WorkItem[];
  get(id: string): WorkItem | undefined;
  select(id: string): WorkItem;
  dispatch<T>(id: string, handoff: (item: WorkItem) => T | Promise<T>): Promise<T>;
  apply(change: WorkQueueChange): readonly WorkItem[];
  snapshot(options?: { pendingOnly?: boolean }): WorkQueueSnapshot;
}

export class WorkQueueError extends Error {}

/** An issued ID belongs to this queue even after its item leaves a pending-only snapshot. */
export function allocatedWorkItemSerial({ idPrefix, items, nextSerial = items.length + 1 }: WorkQueueSnapshot, id: string) {
  const serial = Number(id.slice(idPrefix.length + 1));
  if (Number.isSafeInteger(serial) && serial > 0 && serial < nextSerial && id === `${idPrefix}-${serial}`) {
    return serial;
  }
}

/** The prefix identifies items across snapshots. The caller decides what work to keep. */
export function createWorkQueue(source: string | WorkQueueSnapshot): WorkQueue {
  const snapshot = workQueueSnapshotSchema.parse(
    typeof source === 'string' ? { idPrefix: source, items: [] } : source,
  );
  const { idPrefix, items: initial, nextSerial: savedSerial } = snapshot;
  const itemId = (serial: number) => `${idPrefix}-${serial}`;
  let nextSerial = savedSerial ?? initial.length + 1;
  let previous = 0;
  for (const item of initial) {
    const serial = allocatedWorkItemSerial(snapshot, item.id);
    if (serial === undefined || serial <= previous) {
      throw new WorkQueueError(`Invalid item ID ${item.id}.`);
    }
    previous = serial;
  }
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
    if (!Number.isSafeInteger(nextSerial + add.length)) throw new WorkQueueError('Work item IDs exhausted.');
    const next = items.map(item => edits.get(item.id) ?? item);
    for (const [offset, draft] of add.entries()) {
      next.push({ ...draft, id: itemId(nextSerial + offset), status: 'pending' });
    }
    nextSerial += add.length;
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
    snapshot: ({ pendingOnly } = {}) => {
      const saved = pendingOnly ? items.filter(item => item.status === 'pending') : items;
      return { idPrefix, items: saved.map(item => ({ ...item })), ...(nextSerial !== saved.length + 1 && { nextSerial }) };
    },
  };
}
