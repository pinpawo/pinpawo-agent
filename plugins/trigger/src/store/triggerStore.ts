export type TriggerDeliveryStatus = 'dispatching' | 'accepted' | 'failed';

export type ManagedTriggerSource = 'channel.message.created' | 'schedule.fired' | 'schedule.failed';

/** The literal, channel-local instruction editable through Studio. */
export type ManagedTriggerInput = {
  triggerId: string;
  channelId: string;
  petId: string;
  source: ManagedTriggerSource;
  request: string;
  enabled: boolean;
};

export type ManagedTriggerRule = ManagedTriggerInput & { revision: number };

export interface TriggerRuleStore {
  get(triggerId: string): Promise<ManagedTriggerRule | undefined>;
  /** All rules for the snapshot, or only enabled rules in the given event scope. */
  list(scope?: { channelId: string; source: ManagedTriggerSource }): Promise<ManagedTriggerRule[]>;
  /** Insert when expectedRevision is absent. A conflict leaves the row intact and returns undefined. */
  save(rule: ManagedTriggerInput, expectedRevision?: number): Promise<ManagedTriggerRule | undefined>;
}

/** Admission receipt. A Channel run also supplies its sessionId. */
export type TriggerDeliveryReceipt = { invocationId: string; sessionId?: string };

export type TriggerDelivery = {
  deliveryId: string;
  triggerId: string;
  idempotencyKey: string;
  /** Original destination and rendered input. Older deliveries may have no retained channel. */
  channelId?: string;
  targetPetId?: string;
  request?: string;
  status: TriggerDeliveryStatus;
  note?: string;
  outcomeUnknown?: boolean;
  receipt?: TriggerDeliveryReceipt;
  occurredAt: string;
  updatedAt: string;
};

export type TriggerDeliveryEvent = {
  sequence: number;
  deliveryId: string;
  triggerId: string;
  eventType: 'received' | 'accepted' | 'failed' | 'recovered' | 'retried' | 'redelivered';
  status: TriggerDeliveryStatus;
  note?: string;
  occurredAt: string;
};

/** A status change, applied only while the delivery still has status `from`. */
export type TriggerDeliveryTransition = {
  from: TriggerDeliveryStatus;
  status: TriggerDeliveryStatus;
  /** Replaces the note; absent clears it. */
  note?: string;
  outcomeUnknown?: boolean;
  /** Kept as is when absent. */
  receipt?: TriggerDeliveryReceipt;
  updatedAt: string;
};

/**
 * Trigger persistence. Data operations only; the rules (deduplication,
 * allowed transitions, recovery, events) belong to TriggerService above it.
 */
export interface TriggerStore {
  /** Delivery-only stores do not advertise Studio rule editing. */
  readonly rules?: TriggerRuleStore;
  /** Runs `work` atomically against the store it is given; nested calls join the outer transaction. */
  transaction<T>(work: (store: TriggerStore) => Promise<T>): Promise<T>;
  /** Returns false, inserting nothing, when the trigger already has a delivery with this idempotency key. */
  insertDelivery(delivery: TriggerDelivery): Promise<boolean>;
  getDelivery(deliveryId: string): Promise<TriggerDelivery | undefined>;
  findDelivery(triggerId: string, idempotencyKey: string): Promise<TriggerDelivery | undefined>;
  /** Newest first. */
  listDeliveries(filter?: { status?: TriggerDeliveryStatus; limit?: number }): Promise<TriggerDelivery[]>;
  /** Returns false when the delivery no longer has status `from`. */
  transition(deliveryId: string, change: TriggerDeliveryTransition): Promise<boolean>;
  appendEvent(event: Omit<TriggerDeliveryEvent, 'sequence'>): Promise<TriggerDeliveryEvent>;
  readEvents(after: number, limit: number): Promise<TriggerDeliveryEvent[]>;
  lastEventSequence(): Promise<number>;
}
