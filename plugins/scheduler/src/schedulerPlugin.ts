import type { StudioDispatchQueue, StudioPlugin, StudioPluginContext } from '@pinpawo/studio-core';
import type { StudioHttpRoutesHook } from '@pinpawo-plugin/studio-http';
import type { ChannelInputsHook } from '@pinpawo-plugin/channel';
import { ScheduleConflictError, SchedulerService, type Schedule, type ScheduleReceipt } from './schedulerService';
import type { ScheduleStore } from './store/scheduleStore';
import { KyselyScheduleStore, schedulerMigrations, type SchedulerDatabase } from './store/kysely';

export type CreateSchedulerPluginOptions = {
  /** Defaults to the Scheduler tables in the Studio database. */
  store?: ScheduleStore;
  pollIntervalMs?: number;
  /** Optional recurring read-only audit of resident Pet dispatch queues. */
  dispatchQueueAudit?: false | {
    intervalMs: number;
    attentionStates?: readonly StudioDispatchQueue['state'][];
  };
  httpRoute?: false | { pluginName?: string };
  /** The Channel Plugin that channel-bound schedules post through. */
  channel?: { pluginName?: string };
};

export type SchedulerPlugin = StudioPlugin & {
  /** Available once the Plugin has started. */
  service: SchedulerService;
};

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function isLiveTarget(context: StudioPluginContext, petId: string, channelId: string): boolean {
  return context.listPets().some(pet => pet.petId === petId && pet.channelId === channelId);
}

function readScheduleFields(value: Record<string, unknown>, context: StudioPluginContext) {
  if (!value || typeof value.petId !== 'string' || typeof value.channelId !== 'string'
    || typeof value.request !== 'string' || typeof value.runAt !== 'string') {
    throw new Error('Scheduler request requires petId, channelId, request, and runAt.');
  }
  const { petId, channelId, request, runAt } = value;
  if (!isLiveTarget(context, petId, channelId)) {
    throw new Error('The selected Pet is not active in this Channel.');
  }
  return { petId, channelId, request, runAt };
}

function mutationError(error: unknown) {
  const status = error instanceof ScheduleConflictError ? 409 : 400;
  return { kind: 'json' as const, status, body: { error: asError(error).message } };
}

function readCursor(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`Scheduler ${name} must be a non-negative integer.`);
  return Number(raw);
}

function normalizeDispatchQueueAudit(
  audit: CreateSchedulerPluginOptions['dispatchQueueAudit'],
): { intervalMs: number; attentionStates: ReadonlySet<StudioDispatchQueue['state']> } | null {
  if (audit === undefined || audit === false) return null;
  if (!Number.isSafeInteger(audit.intervalMs) || audit.intervalMs < 1_000) {
    throw new Error('Scheduler dispatchQueueAudit.intervalMs must be an integer of at least 1000.');
  }
  const attentionStates = audit.attentionStates ?? ['waiting', 'blocked'];
  const allowedStates = new Set<StudioDispatchQueue['state']>(['open', 'busy', 'waiting', 'blocked']);
  if (attentionStates.length === 0 || attentionStates.some((state) => !allowedStates.has(state))) {
    throw new Error('Scheduler dispatchQueueAudit.attentionStates must contain known dispatch queue states.');
  }
  return {
    intervalMs: audit.intervalMs,
    attentionStates: new Set(attentionStates),
  };
}

export function createSchedulerPlugin(options: CreateSchedulerPluginOptions = {}): SchedulerPlugin {
  let current: SchedulerService | undefined;
  function schedulerService(): SchedulerService {
    if (!current) throw new Error('Scheduler Plugin is not started.');
    return current;
  }
  const pollIntervalMs = options.pollIntervalMs ?? 250;
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 10) {
    throw new Error('Scheduler pollIntervalMs must be an integer of at least 10.');
  }
  const dispatchQueueAudit = normalizeDispatchQueueAudit(options.dispatchQueueAudit);
  let context: StudioPluginContext | undefined;
  let timer: NodeJS.Timeout | undefined;
  let dispatchQueueAuditTimer: NodeJS.Timeout | undefined;
  let initialDispatchQueueAuditTimer: NodeJS.Timeout | undefined;
  let unsubscribeMutations: (() => void) | undefined;
  let unsubscribeActivation: (() => void) | undefined;
  // Due schedules wait until every Plugin has started: a schedule
  // must not fail just because the Channel Plugin starts after this one.
  let activated = false;
  let unregisterRoutes: (() => void) | undefined;
  let removeChannelInputs: (() => void) | undefined;
  let channelInputs: ChannelInputsHook | undefined;
  let polling: Promise<void> | undefined;

  const dispatchSchedule = async (service: SchedulerService, schedule: Schedule) => {
    const { scheduleId, channelId, petId, request } = schedule;
    if (!channelInputs) return service.fail(scheduleId, 'This schedule needs the Channel Plugin, which is not running.');
    if (!context || !isLiveTarget(context, petId, channelId)) {
      return service.fail(scheduleId, 'The selected Pet is not a member of this Channel.');
    }
    let receipt: ScheduleReceipt;
    try {
      receipt = await channelInputs.run(channelId, petId, request,
        { kind: 'scheduler', id: scheduleId }, { idempotencyKey: `schedule:${scheduleId}` });
      if (!receipt?.invocationId?.trim()) throw new Error('Channel did not return an admission receipt.');
    } catch (cause) {
      // Channel can throw while confirming the session after Studio admitted the work.
      const error = asError(cause);
      const detail = error.message.replaceAll('\0', '').trim();
      if (error.name === 'PetDispatchRefusedError') {
        return service.fail(scheduleId, detail || 'The Pet refused dispatch.');
      }
      const note = 'Dispatch outcome unknown. Check for an existing invocation before resubmitting.';
      return service.markOutcomeUnknown(scheduleId, detail ? `${note} ${detail}` : note);
    }
    try {
      // The receipt confirms admission. Execution and any Channel reply happen separately.
      await service.markDispatched(scheduleId, receipt);
    } catch (error) {
      const note = 'Dispatch outcome unknown after receipt storage failed. Admission was acknowledged. Check before resubmitting.';
      try {
        await service.markOutcomeUnknown(scheduleId, note, receipt);
      } catch {
        // The receipt columns themselves may be unwritable. Preserve the warning if possible.
        await service.markOutcomeUnknown(scheduleId, note);
      }
      throw error;
    }
  };

  const poll = async () => {
    if (polling || !context || !activated) return;
    polling = (async () => {
      const service = schedulerService();
      while (activated) {
        const schedule = await service.claimDue(new Date(), () => activated);
        if (!schedule) break;
        await dispatchSchedule(service, schedule);
      }
    })();
    try {
      await polling;
    } finally {
      polling = undefined;
    }
  };

  const requestPoll = () => {
    void poll().catch((error) => {
      context?.notify({
        type: 'schedule.poll_failed',
        payload: { message: asError(error).message },
      });
    });
  };

  const auditDispatchQueues = () => {
    if (!context || !dispatchQueueAudit) return;
    const queues = context.listDispatchQueues();
    const attention = queues.filter(({ state }) => dispatchQueueAudit.attentionStates.has(state));
    if (attention.length === 0) return;
    context.notify({
      type: 'dispatch.queues_attention_required',
      payload: {
        queues: attention,
        attentionStates: [...dispatchQueueAudit.attentionStates],
        checkedAt: new Date().toISOString(),
      },
    });
  };

  return {
    name: 'scheduler',
    toolkits: [],
    get service() { return schedulerService(); },
    start: async (pluginContext) => {
      if (context) throw new Error('Scheduler Plugin is already started.');
      context = pluginContext;
      try {
        const store = options.store ?? new KyselyScheduleStore(
          await pluginContext.storage.open<SchedulerDatabase>(schedulerMigrations(pluginContext.storage.dialect)),
        );
        const service = new SchedulerService(store);
        current = service;
        unsubscribeMutations = service.subscribe(({ schedule, event }) => {
          const type = event.eventType === 'dispatched'
            ? 'schedule.fired'
            : `schedule.${event.eventType}`;
          pluginContext.notify({
            type,
            payload: {
              scheduleId: schedule.scheduleId,
              petId: schedule.petId,
              channelId: schedule.channelId,
              status: schedule.status,
              ...(schedule.receipt === undefined ? {} : { receipt: schedule.receipt }),
              ...(schedule.outcomeUnknown === undefined ? {} : { outcomeUnknown: schedule.outcomeUnknown }),
              sequence: event.sequence,
              ...(event.note === undefined ? {} : { note: event.note }),
            },
          });
          if (event.eventType === 'created' || event.eventType === 'edited') requestPoll();
        });
        await service.recoverInterrupted();
        unsubscribeActivation = pluginContext.subscribe((event) => {
          if (event.source !== 'studio' || event.type !== 'plugins.activated') return;
          activated = true;
          requestPoll();
        });
        removeChannelInputs = pluginContext.hooks.contribute<ChannelInputsHook>(
          options.channel?.pluginName ?? 'channel',
          'inputs',
          (hook) => {
            channelInputs = hook;
            return () => {
              if (channelInputs !== hook) return;
              channelInputs = undefined;
              // Channel can stop first during reverse-order Plugin shutdown.
              activated = false;
            };
          },
        );
        const route = options.httpRoute;
        if (route !== false) {
          unregisterRoutes = pluginContext.hooks.contribute<StudioHttpRoutesHook>(
            route?.pluginName ?? 'http',
            'routes',
            (routes) => {
              const base = '/scheduler';
              const unregister: Array<() => void> = [];
              try {
                unregister.push(routes.register({
                  method: 'GET', path: base,
                  handle: async () => ({ kind: 'json', body: {
                    ...await service.snapshot(),
                    supportsEditing: !!store.editSchedule && !!store.insertScheduleOnce,
                  } }),
                }));
                unregister.push(routes.register({
                  method: 'POST', path: base,
                  handle: async ({ readJson }) => {
                    try {
                      const value = await readJson() as Record<string, unknown>;
                      const fields = readScheduleFields(value, pluginContext);
                      if (value.creationKey !== undefined && typeof value.creationKey !== 'string') {
                        throw new Error('Scheduler creationKey must be a UUID.');
                      }
                      const schedule = await service.create({ ...fields, creationKey: value.creationKey });
                      return { kind: 'json', status: 201, body: { schedule } };
                    } catch (error) {
                      return mutationError(error);
                    }
                  },
                }));
                unregister.push(routes.register({
                  method: 'POST', path: `${base}/control`,
                  handle: async ({ readJson }) => {
                    try {
                      const value = await readJson() as Record<string, unknown>;
                      if (!value || typeof value.scheduleId !== 'string') {
                        throw new Error('Scheduler control requires scheduleId.');
                      }
                      if (value.action === 'cancel') {
                        const { expectedUpdatedAt } = value;
                        if (expectedUpdatedAt !== undefined && typeof expectedUpdatedAt !== 'string') {
                          throw new Error('Scheduler expectedUpdatedAt must be a string.');
                        }
                        const schedule = await service.cancel(value.scheduleId, expectedUpdatedAt);
                        return { kind: 'json', body: { schedule } };
                      }
                      if (value.action !== 'edit' || typeof value.expectedUpdatedAt !== 'string') {
                        throw new Error('Scheduler control requires action=cancel or action=edit with expectedUpdatedAt.');
                      }
                      const schedule = await service.edit({
                        ...readScheduleFields(value, pluginContext),
                        scheduleId: value.scheduleId,
                        expectedUpdatedAt: value.expectedUpdatedAt,
                      });
                      return { kind: 'json', body: { schedule } };
                    } catch (error) {
                      return mutationError(error);
                    }
                  },
                }));
                unregister.push(routes.register({
                  method: 'GET', path: `${base}/events`,
                  handle: async ({ url }) => {
                    try {
                      return {
                        kind: 'json',
                        body: { events: await service.events(
                          readCursor(url, 'after', 0),
                          readCursor(url, 'limit', 200),
                        ) },
                      };
                    } catch (error) {
                      return { kind: 'json', status: 400, body: { error: asError(error).message } };
                    }
                  },
                }));
              } catch (error) {
                for (const remove of unregister.reverse()) remove();
                throw error;
              }
              return () => { for (const remove of unregister.reverse()) remove(); };
            },
          );
        }
        timer = setInterval(requestPoll, pollIntervalMs);
        timer.unref();
        if (dispatchQueueAudit) {
          dispatchQueueAuditTimer = setInterval(auditDispatchQueues, dispatchQueueAudit.intervalMs);
          dispatchQueueAuditTimer.unref();
          // Run after the activation loop has started all configured listeners.
          initialDispatchQueueAuditTimer = setTimeout(auditDispatchQueues, 0);
          initialDispatchQueueAuditTimer.unref();
        }
      } catch (error) {
        if (timer) clearInterval(timer);
        timer = undefined;
        if (dispatchQueueAuditTimer) clearInterval(dispatchQueueAuditTimer);
        dispatchQueueAuditTimer = undefined;
        if (initialDispatchQueueAuditTimer) clearTimeout(initialDispatchQueueAuditTimer);
        initialDispatchQueueAuditTimer = undefined;
        context = undefined;
        activated = false;
        unsubscribeMutations?.();
        unsubscribeMutations = undefined;
        unsubscribeActivation?.();
        unsubscribeActivation = undefined;
        unregisterRoutes?.();
        unregisterRoutes = undefined;
        removeChannelInputs?.();
        removeChannelInputs = undefined;
        current = undefined;
        throw error;
      }
    },
    stop: async () => {
      activated = false;
      unsubscribeActivation?.();
      unsubscribeActivation = undefined;
      if (timer) clearInterval(timer);
      timer = undefined;
      if (dispatchQueueAuditTimer) clearInterval(dispatchQueueAuditTimer);
      dispatchQueueAuditTimer = undefined;
      if (initialDispatchQueueAuditTimer) clearTimeout(initialDispatchQueueAuditTimer);
      initialDispatchQueueAuditTimer = undefined;
      unregisterRoutes?.();
      unregisterRoutes = undefined;
      try {
        await polling;
      } finally {
        context = undefined;
        unsubscribeMutations?.();
        unsubscribeMutations = undefined;
        removeChannelInputs?.();
        removeChannelInputs = undefined;
        current = undefined;
      }
    },
  };
}

export function createStudioPlugin(value: Record<string, unknown> | undefined): SchedulerPlugin {
  const options = value ?? {};
  const allowed = new Set(['pollIntervalMs', 'dispatchQueueAudit', 'httpRoute', 'channel']);
  const unknown = Object.keys(options).find((key) => !allowed.has(key));
  if (unknown) throw new Error(`Scheduler Plugin option "${unknown}" is not supported.`);
  if (options.pollIntervalMs !== undefined && typeof options.pollIntervalMs !== 'number') {
    throw new Error('Scheduler Plugin option "pollIntervalMs" must be a number.');
  }
  const dispatchQueueAudit = options.dispatchQueueAudit;
  if (dispatchQueueAudit !== undefined && dispatchQueueAudit !== false
    && (!dispatchQueueAudit || typeof dispatchQueueAudit !== 'object' || Array.isArray(dispatchQueueAudit))) {
    throw new Error('Scheduler Plugin option "dispatchQueueAudit" must be false or an object.');
  }
  if (dispatchQueueAudit && typeof dispatchQueueAudit === 'object' && !Array.isArray(dispatchQueueAudit)) {
    const audit = dispatchQueueAudit as Record<string, unknown>;
    if (Object.keys(audit).some((key) => key !== 'intervalMs' && key !== 'attentionStates')
      || typeof audit.intervalMs !== 'number'
      || (audit.attentionStates !== undefined
        && (!Array.isArray(audit.attentionStates)
          || audit.attentionStates.some((state) => typeof state !== 'string')))) {
      throw new Error('Scheduler Plugin option "dispatchQueueAudit" is invalid.');
    }
  }
  const httpRoute = options.httpRoute;
  if (httpRoute !== undefined && httpRoute !== false
    && (!httpRoute || typeof httpRoute !== 'object' || Array.isArray(httpRoute)
      || Object.keys(httpRoute).some((key) => key !== 'pluginName')
      || ('pluginName' in httpRoute && typeof httpRoute.pluginName !== 'string'))) {
    throw new Error('Scheduler Plugin option "httpRoute" must be false or a route object.');
  }
  const channel = options.channel;
  if (channel !== undefined
    && (!channel || typeof channel !== 'object' || Array.isArray(channel)
      || Object.keys(channel).some((key) => key !== 'pluginName')
      || ('pluginName' in channel && typeof channel.pluginName !== 'string'))) {
    throw new Error('Scheduler Plugin option "channel" must be an object with an optional pluginName.');
  }
  return createSchedulerPlugin({
    ...(typeof options.pollIntervalMs === 'number' ? { pollIntervalMs: options.pollIntervalMs } : {}),
    ...(dispatchQueueAudit === false
      ? { dispatchQueueAudit: false as const }
      : dispatchQueueAudit && typeof dispatchQueueAudit === 'object' && !Array.isArray(dispatchQueueAudit)
        ? {
          dispatchQueueAudit: {
            intervalMs: (dispatchQueueAudit as { intervalMs: number }).intervalMs,
            ...((dispatchQueueAudit as { attentionStates?: string[] }).attentionStates === undefined
              ? {}
              : { attentionStates: (dispatchQueueAudit as { attentionStates: StudioDispatchQueue['state'][] }).attentionStates }),
          },
        }
        : {}),
    ...(httpRoute !== undefined
      ? { httpRoute: httpRoute as false | { pluginName?: string } }
      : {}),
    ...(channel !== undefined ? { channel: channel as { pluginName?: string } } : {}),
  });
}
