import type { ChannelPetRecord, ChannelRow } from '../channelData';

export type Receipt = { invocationId: string; sessionId?: string };
type Outcome = { receipt?: Receipt; note?: string; outcomeUnknown?: boolean };
export type Schedule = Outcome & {
  scheduleId: string; channelId: string; petId: string; runAt: string; request: string;
  status: 'scheduled' | 'dispatching' | 'dispatched' | 'failed' | 'cancelled';
  createdAt: string; updatedAt: string;
};
export type Delivery = Outcome & {
  deliveryId: string; triggerId: string; idempotencyKey: string; channelId?: string;
  targetPetId?: string; request?: string; occurredAt: string; updatedAt: string;
  status: 'dispatching' | 'accepted' | 'failed';
};
export type Rule = {
  triggerId: string; channelId?: string; managed?: boolean; enabled?: boolean; revision?: number;
  target: { kind: 'pet'; petId: string } | { kind: 'event_payload'; path: string; allowedPetIds?: string[] };
  request: string | { template: string; context?: string[] };
  source: {
    kind: string; eventSource?: string; type?: string; typePrefix?: string; event?: string; action?: string;
  };
};
export type HistoryEvent = {
  sequence: number; eventType: string; occurredAt: string; note?: string;
  scheduleId?: string; deliveryId?: string; triggerId?: string; status?: string; channelId?: string;
};
export type Snapshot = {
  channels: ChannelRow[]; pets: ChannelPetRecord[];
  schedules: Schedule[]; triggers: Rule[]; deliveries: Delivery[];
  schedulerEvents: HistoryEvent[]; triggerEvents: HistoryEvent[];
  supportsEditing: boolean; supportsRuleEditing: boolean;
  schedulerError?: string; triggerError?: string; directoryError?: string;
  schedulerHistoryError?: string; triggerHistoryError?: string;
};
export type Scope = { channelId: string; petId?: string };

export const sources = {
  'channel.message.created': 'A person posts a message',
  'schedule.fired': 'A scheduled request is accepted',
  'schedule.failed': 'A scheduled request fails admission',
};
export type Source = keyof typeof sources;
export type RuleInput = {
  triggerId: string; channelId: string; petId: string; source: Source;
  request: string; enabled: boolean; expectedRevision?: number;
};

export function ruleSource(rule: Rule) {
  const source = rule.source;
  if (source.kind === 'studio_event') {
    return rule.managed && isSource(source.type) ? sources[source.type]
      : `${source.eventSource} · ${source.type ?? (source.typePrefix ?? '') + '*'}`;
  }
  if (source.kind === 'github') return ['GitHub', source.event, source.action].filter(Boolean).join(' · ');
  return source.kind === 'http' ? 'HTTP' : source.kind;
}

export function instruction(rule: Rule) {
  return typeof rule.request === 'string' ? rule.request : rule.request.template;
}

function isSource(value?: string): value is Source {
  return !!value && Object.hasOwn(sources, value);
}

export function editableRule(rule: Rule): RuleInput | undefined {
  const source = rule.source.type;
  if (rule.managed !== true || !Number.isSafeInteger(rule.revision) || !rule.channelId
    || rule.target.kind !== 'pet' || typeof rule.enabled !== 'boolean'
    || rule.source.kind !== 'studio_event' || !isSource(source)
    || rule.source.eventSource !== (source === 'channel.message.created' ? 'channel' : 'scheduler')
    || typeof rule.request === 'string' || typeof rule.request.template !== 'string' || rule.request.context?.length) return;
  return {
    triggerId: rule.triggerId, channelId: rule.channelId, petId: rule.target.petId,
    source, request: rule.request.template, enabled: rule.enabled, expectedRevision: rule.revision,
  };
}

export function eligiblePets(data: Snapshot, channelId: string) {
  if (!channelId || !data.channels.some(item => item.channelId === channelId)) return [];
  return data.pets.filter(pet => pet.channelId === channelId && !pet.closedAt && !pet.removedAt);
}

export function initialPet(data: Snapshot, { channelId, petId }: Scope) {
  const choices = eligiblePets(data, channelId);
  if (petId) return choices.some(pet => pet.petId === petId) ? petId : '';
  return choices.length === 1 ? choices[0].petId : '';
}

export function unknownOutcome(row: Outcome) {
  return row.outcomeUnknown === true || /outcome (?:is )?unknown|unknown (?:dispatch )?outcome/i.test(row.note ?? '');
}

export function deliveryAction(delivery: Delivery) {
  if (unknownOutcome(delivery)) return;
  if (delivery.status === 'failed' && !delivery.receipt) return 'retry';
  if (delivery.status === 'accepted') return 'redeliver';
}

// A historical delivery may have no recorded Channel. Never infer it from a mutable definition.
export function inChannel(data: Snapshot, id: string) {
  if (!id) return data;
  const matches = (row: { channelId?: string }) => row.channelId === id;
  const schedules = data.schedules.filter(matches);
  const triggers = data.triggers.filter(matches);
  const deliveries = data.deliveries.filter(matches);
  const scheduleIds = new Set(schedules.map(item => item.scheduleId));
  const deliveryIds = new Set(deliveries.map(item => item.deliveryId));
  const triggerIds = new Set(triggers.map(item => item.triggerId));
  return {
    ...data, schedules, triggers, deliveries,
    schedulerEvents: data.schedulerEvents.filter(event => event.channelId ? matches(event) : scheduleIds.has(event.scheduleId!)),
    triggerEvents: data.triggerEvents.filter(event => event.channelId ? matches(event)
      : event.deliveryId ? deliveryIds.has(event.deliveryId) : triggerIds.has(event.triggerId!)),
  };
}

export function timeLabel(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }) : 'Time unknown';
}

export function localTime(date: Date) {
  if (!Number.isFinite(date.getTime())) return '';
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function utcTime(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toISOString().replace('T', ' ').replace(/(?:\.000)?Z$/, ' UTC') : 'Time unknown';
}

export function scheduleTime(input: string, now = Date.now(), originalRunAt?: string): { runAt?: string; error?: string } {
  if (!input) return {};
  const past = { error: 'Choose a future time.' };
  // The saved instant already disambiguates a repeated minute and may include sub-minute precision.
  if (originalRunAt) {
    const original = new Date(originalRunAt);
    if (localTime(original) === input) {
      const day = originalRunAt.slice(0, 10);
      if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(originalRunAt) || new Date(day).toJSON()?.slice(0, 10) !== day) {
        return { error: 'The saved time is invalid. Choose a new time.' };
      }
      return original.getTime() > now ? { runAt: originalRunAt } : past;
    }
  }

  // datetime-local silently normalizes gaps and chooses the earlier instant in a fold.
  // Reject both for new selections, including transitions shorter than an hour.
  const instant = new Date(input);
  if (localTime(instant) !== input) return { error: 'This local time does not exist. Check the date and daylight saving change.' };
  const nextDay = new Date(instant.getTime() + 86_400_000);
  const offsetChange = nextDay.getTimezoneOffset() - instant.getTimezoneOffset();
  if (offsetChange > 0 && localTime(new Date(instant.getTime() + offsetChange * 60_000)) === input) {
    return { error: 'This local time occurs twice during a clock change. Choose an unambiguous time.' };
  }
  if (instant.getTime() <= now) return past;
  return { runAt: instant.toISOString() };
}
