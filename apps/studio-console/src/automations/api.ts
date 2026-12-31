import { readChannelPages, type ChannelPetRecord, type ChannelRow } from '../channelData';
import type { Delivery, HistoryEvent, Rule, Schedule, Snapshot } from './model';

export type Connection = { url: string; headers: Record<string, string> };

export class AutomationError extends Error {
  constructor(readonly status: number, detail?: string) {
    super(status === 401 ? 'Authentication failed (401). Reconnect with a Studio token.'
      : status === 403 ? 'Access denied (403). Studio permission is required.'
      : status === 409 ? 'Conflict (409). Review the latest record before trying again.' + (detail ? ' ' + detail : '')
      : status === 404 ? 'This Studio Host does not expose this API (404).'
      : status >= 500 ? `Studio returned an error (${status}).`
      : detail || 'Studio did not return a valid response.');
  }
}

export function errorText(error: unknown) {
  return error instanceof AutomationError ? error.message : 'Could not reach Studio. Check the connection and refresh.';
}

export async function request<T>(connection: Connection, path: string, signal: AbortSignal, body?: object): Promise<T> {
  const response = await fetch(connection.url + path, {
    signal, headers: connection.headers, redirect: 'error',
    ...(body && { method: 'POST', body: JSON.stringify(body), headers: { ...connection.headers, 'Content-Type': 'application/json' } }),
  });
  const value = await response.json().catch(() => null);
  if (!response.ok) throw new AutomationError(response.status, typeof value?.error === 'string' ? value.error : undefined);
  if (!value || typeof value !== 'object') throw new AutomationError(0);
  return value as T;
}

async function resource<T>(load: () => Promise<T>) {
  try { return { value: await load(), error: undefined }; }
  catch (error) { return { value: undefined, error: errorText(error) }; }
}

function list<T>(value: T[]) {
  if (!Array.isArray(value)) throw new AutomationError(0);
  return value;
}

export async function loadSnapshot(connection: Connection, signal: AbortSignal): Promise<Snapshot> {
  const get = <T,>(path: string) => request<T>(connection, path, signal);
  async function domain<T extends { lastEventSequence?: number }>(path: string, parse: (data: T) => void) {
    const result = await resource(async () => {
      const data = await get<T>(path);
      parse(data);
      return data;
    });
    if (!result.value) return { ...result, events: [], historyError: undefined };
    const sequence = result.value.lastEventSequence ?? 0;
    const after = Number.isSafeInteger(sequence) ? Math.max(0, sequence - 200) : 0;
    const history = await resource(async () =>
      list((await get<{ events: HistoryEvent[] }>(`${path}/events?after=${after}&limit=200`)).events));
    return { ...result, events: history.value ?? [], historyError: history.error };
  }
  const [channels, pets, scheduler, trigger] = await Promise.all([
    resource(() => readChannelPages<ChannelRow>(get, '/channels', 'channels')),
    resource(async () => list((await get<{ pets: ChannelPetRecord[] }>('/pets')).pets)),
    domain<{ schedules: Schedule[]; supportsEditing?: boolean; lastEventSequence?: number }>('/scheduler', data => list(data.schedules)),
    domain<{ triggers: Rule[]; deliveries: Delivery[]; supportsRuleEditing?: boolean; lastEventSequence?: number }>('/triggers', data => {
      list(data.triggers);
      list(data.deliveries);
    }),
  ]);
  return {
    channels: channels.value ?? [], pets: pets.value ?? [], directoryError: channels.error ?? pets.error,
    schedules: scheduler.value?.schedules ?? [], supportsEditing: scheduler.value?.supportsEditing === true,
    schedulerEvents: scheduler.events, schedulerError: scheduler.error, schedulerHistoryError: scheduler.historyError,
    triggers: trigger.value?.triggers ?? [], deliveries: trigger.value?.deliveries ?? [],
    supportsRuleEditing: trigger.value?.supportsRuleEditing === true,
    triggerEvents: trigger.events, triggerError: trigger.error, triggerHistoryError: trigger.historyError,
  };
}
