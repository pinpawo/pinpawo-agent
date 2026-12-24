export type ScheduleStatus = 'scheduled' | 'dispatching' | 'dispatched' | 'failed' | 'cancelled';

/** Evidence of admission to the Pet's Channel session, not completion. */
export type ScheduleReceipt = { invocationId: string; sessionId?: string };

export type Schedule = {
  scheduleId: string;
  petId: string;
  /** The Channel the Pet runs in; its reply becomes a message there. */
  channelId: string;
  request: string;
  runAt: string;
  status: ScheduleStatus;
  note?: string;
  receipt?: ScheduleReceipt;
  outcomeUnknown?: boolean;
  createdAt: string;
  updatedAt: string;
};

export type ScheduleFields = Pick<Schedule, 'petId' | 'channelId' | 'request' | 'runAt'>;

export type ScheduleEvent = {
  sequence: number;
  scheduleId: string;
  eventType: 'created' | 'edited' | 'claimed' | 'dispatched' | 'failed' | 'cancelled' | 'recovered';
  status: ScheduleStatus;
  note?: string;
  occurredAt: string;
};

/** A status change, applied only while the schedule still has status `from`. */
export type ScheduleTransition = {
  from: ScheduleStatus;
  /** Match the version selected for a claim or confirmed for cancellation. */
  expectedUpdatedAt?: string;
  /** Recheck runAt against the cutoff used to select the candidate. */
  dueBy?: string;
  status: ScheduleStatus;
  /** Replaces the note; absent clears it. */
  note?: string;
  receipt?: ScheduleReceipt;
  outcomeUnknown?: boolean;
  updatedAt: string;
};

/**
 * Scheduler persistence. Data operations only; the rules (which transitions
 * are allowed, recovery, events) belong to SchedulerService above it.
 */
export interface ScheduleStore {
  /** Runs `work` atomically against the store it is given; nested calls join the outer transaction. */
  transaction<T>(work: (store: ScheduleStore) => Promise<T>): Promise<T>;
  insertSchedule(schedule: Schedule): Promise<void>;
  /** Insert or return the winner and its original input hash on key conflict. */
  insertScheduleOnce?(schedule: Schedule, key: string, hash: string): Promise<{ schedule: Schedule; hash: string } | undefined>;
  /** Only update a scheduled row with the given version, returning the updated row. */
  editSchedule?(id: string, expectedUpdatedAt: string, fields: ScheduleFields & { updatedAt: string }): Promise<Schedule | undefined>;
  getSchedule(scheduleId: string): Promise<Schedule | undefined>;
  /** In run order. */
  listSchedules(filter?: { status?: ScheduleStatus; dueBy?: string; limit?: number }): Promise<Schedule[]>;
  /** Returns false when the status, supplied version or due time check fails. */
  transition(scheduleId: string, change: ScheduleTransition): Promise<boolean>;
  appendEvent(event: Omit<ScheduleEvent, 'sequence'>): Promise<ScheduleEvent>;
  readEvents(after: number, limit: number): Promise<ScheduleEvent[]>;
  lastEventSequence(): Promise<number>;
}
