import { createHmac, timingSafeEqual } from 'node:crypto';
import type { StudioEvent, StudioPlugin, StudioPluginContext } from '@pinpawo/studio-core';
import type { StudioHttpRoutesHook } from '@pinpawo-plugin/studio-http';
import type { ChannelInputsHook } from '@pinpawo-plugin/channel';
import { TriggerService, type TriggerDelivery } from './triggerService';
import { managedDefinition, managedEventScope, managedRuleRoute } from './managedRules';
import type { TriggerStore } from './store/triggerStore';
import { KyselyTriggerStore, triggerMigrations, type TriggerDatabase } from './store/kysely';

export type HttpTriggerSource = {
  kind: 'http';
  secret: string;
};

export type StudioEventTriggerSource = {
  kind: 'studio_event';
  eventSource: string;
  type?: string;
  typePrefix?: string;
};

export type GitHubTriggerSource = {
  kind: 'github';
  secret: string;
  event: string;
  action?: string;
};

export type TriggerRequestTemplate = {
  /** Logic-free interpolation over the normalized Trigger request envelope. */
  template: string;
  /** Optional envelope paths appended as a bounded, explicit JSON context. */
  context?: readonly string[];
};

export type TriggerRequest = string | TriggerRequestTemplate;

/** Explicit rule-owned target resolution. The producer only supplies event facts. */
export type TriggerTarget =
  | { kind: 'pet'; petId: string }
  | { kind: 'event_payload'; path: string; allowedPetIds?: readonly string[] };

export type TriggerDefinition = {
  triggerId: string;
  source: HttpTriggerSource | StudioEventTriggerSource | GitHubTriggerSource;
  /** Legacy shorthand for a static target. New rules should use target. */
  petId?: string;
  target?: TriggerTarget;
  /**
   * Deliver through this Channel's `inputs.run()`: the target Pet runs the request
   * in its Channel session and its public reply lands in the Channel. The request
   * itself is not a Channel message.
   */
  channelId: string;
  request: TriggerRequest;
};

/** A definition after parseDefinitions: the petId shorthand is folded into target. */
type ParsedTriggerDefinition = Omit<TriggerDefinition, 'petId' | 'target'> & { target: TriggerTarget };

export type CreateTriggerPluginOptions = {
  triggers: readonly TriggerDefinition[];
  /** Defaults to the Trigger tables in the Studio database. */
  store?: TriggerStore;
  httpRoute?: false | { pluginName?: string };
  /** The Channel Plugin that channel-bound rules post through. */
  channel?: { pluginName?: string };
};

export type TriggerPlugin = StudioPlugin & {
  /** Available once the Plugin has started. */
  service: TriggerService;
};

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function secureEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function verifyGitHubSignature(body: string, signature: string | string[] | undefined, secret: string): boolean {
  if (typeof signature !== 'string' || !signature.startsWith('sha256=')) return false;
  const expected = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  return secureEqual(signature, expected);
}

function readTriggerSecret(header: string | string[] | undefined): string | null {
  if (typeof header !== 'string') return null;
  return /^Trigger\s+(.+)$/i.exec(header)?.[1]?.trim() || null;
}

function readHeaderValue(header: string | string[] | undefined): string | null {
  return typeof header === 'string' && header.trim() ? header.trim() : null;
}

function readCursor(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`Trigger ${name} must be a non-negative integer.`);
  return Number(raw);
}

function stringifyTriggerContext(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'null';
  } catch {
    return '{"unserializable":true}';
  }
}

type TriggerRequestEnvelope = {
  triggerId: string;
  source: {
    kind: 'http' | 'github' | 'studio_event';
    event?: string;
    action?: string;
    deliveryId?: string;
  };
  event?: {
    source: string;
    type: string;
    metadata?: StudioEvent['metadata'];
    occurredAt: string;
  };
  payload: unknown;
};

const TEMPLATE_EXPRESSION = /{{\s*([A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*)\s*}}/g;
const BLOCKED_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const MANAGED_EVENT_KEY_PREFIX = 'managed:studio:';

function validateTemplatePath(value: string, label: string): string {
  const candidate = value.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/.test(candidate)
    || candidate.split('.').some((segment) => BLOCKED_PATH_SEGMENTS.has(segment))) {
    throw new Error(`${label} must be a safe dot-separated Trigger context path.`);
  }
  return candidate;
}

function readEnvelopePath(envelope: TriggerRequestEnvelope, pathValue: string): unknown {
  let current: unknown = envelope;
  for (const segment of pathValue.split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current)
      || !Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function renderTemplateValue(value: unknown): string {
  return typeof value === 'string' ? value : stringifyTriggerContext(value);
}

function renderTriggerRequest(
  request: TriggerRequestTemplate,
  envelope: TriggerRequestEnvelope,
): string {
  const rendered = request.template.replace(TEMPLATE_EXPRESSION, (_expression, rawPath: string) => {
    const pathValue = validateTemplatePath(rawPath, 'Trigger request template expression');
    const value = readEnvelopePath(envelope, pathValue);
    if (value === undefined) {
      throw new Error(`Trigger request template path "${pathValue}" is unavailable.`);
    }
    return renderTemplateValue(value);
  });
  const selected = Object.fromEntries((request.context ?? []).flatMap((pathValue) => {
    const value = readEnvelopePath(envelope, pathValue);
    return value === undefined ? [] : [[pathValue, value]];
  }));
  return Object.keys(selected).length > 0
    ? `${rendered}\n\nTrigger context:\n${stringifyTriggerContext(selected)}`
    : rendered;
}

function buildTriggerRequestEnvelope(
  definition: ParsedTriggerDefinition,
  context:
    | { kind: 'http'; payload: unknown }
    | { kind: 'github'; event: string; action?: string; deliveryId: string; payload: unknown }
    | { kind: 'studio_event'; event: StudioEvent },
): TriggerRequestEnvelope {
  if (context.kind === 'http') {
    return {
      triggerId: definition.triggerId,
      source: { kind: 'http' },
      payload: context.payload,
    };
  }
  if (context.kind === 'github') {
    return {
      triggerId: definition.triggerId,
      source: {
        kind: 'github',
        event: context.event,
        ...(context.action === undefined ? {} : { action: context.action }),
        deliveryId: context.deliveryId,
      },
      payload: context.payload,
    };
  }
  return {
    triggerId: definition.triggerId,
    source: { kind: 'studio_event' },
    event: {
      source: context.event.source,
      type: context.event.type,
      ...(context.event.metadata === undefined ? {} : { metadata: context.event.metadata }),
      occurredAt: context.event.occurredAt,
    },
    payload: context.event.payload,
  };
}

function buildTriggerRequest(
  definition: ParsedTriggerDefinition,
  context:
    | { kind: 'http'; payload: unknown }
    | { kind: 'github'; event: string; action?: string; deliveryId: string; payload: unknown }
    | { kind: 'studio_event'; event: StudioEvent },
): string {
  if (typeof definition.request !== 'string') {
    return renderTriggerRequest(
      definition.request,
      buildTriggerRequestEnvelope(definition, context),
    );
  }
  const detail = context.kind === 'http'
    ? { source: 'http', payload: context.payload }
    : context.kind === 'github'
      ? {
        source: 'github',
        event: context.event,
        ...(context.action === undefined ? {} : { action: context.action }),
        deliveryId: context.deliveryId,
        payload: context.payload,
      }
    : {
      source: context.event.source,
      type: context.event.type,
      metadata: context.event.metadata,
      payload: context.event.payload,
      occurredAt: context.event.occurredAt,
    };
  return `${definition.request}\n\nTrigger context:\n${stringifyTriggerContext(detail)}`;
}

function resolveTargetPetId(definition: ParsedTriggerDefinition, envelope: TriggerRequestEnvelope): string {
  const target = definition.target;
  if (target.kind === 'pet') return target.petId;
  const value = readEnvelopePath(envelope, target.path);
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Trigger "${definition.triggerId}" target path "${target.path}" did not resolve to a petId.`);
  }
  const petId = value.trim();
  if (target.allowedPetIds && !target.allowedPetIds.includes(petId)) {
    throw new Error(`Trigger "${definition.triggerId}" target "${petId}" is not allowed by this rule.`);
  }
  return petId;
}

function permitsTargetPetId(definition: ParsedTriggerDefinition, petId: string): boolean {
  const target = definition.target;
  return target.kind === 'pet'
    ? target.petId === petId
    : target.allowedPetIds === undefined || target.allowedPetIds.includes(petId);
}

function matchesStudioEvent(source: StudioEventTriggerSource, event: StudioEvent): boolean {
  if (source.eventSource !== event.source) return false;
  if (source.type !== undefined && source.type !== event.type) return false;
  return source.typePrefix === undefined || event.type.startsWith(source.typePrefix);
}

function publicDefinition(definition: ParsedTriggerDefinition): Record<string, unknown> {
  return {
    triggerId: definition.triggerId,
    source: definition.source.kind === 'studio_event'
      ? definition.source
      : definition.source.kind === 'github'
        ? {
          kind: 'github',
          event: definition.source.event,
          ...(definition.source.action === undefined ? {} : { action: definition.source.action }),
        }
        : { kind: 'http' },
    target: definition.target,
    channelId: definition.channelId,
    request: definition.request,
  };
}

function parseDefinitions(input: readonly TriggerDefinition[]): Map<string, ParsedTriggerDefinition> {
  const definitions = new Map<string, ParsedTriggerDefinition>();
  for (const { petId, ...definition } of input) {
    const triggerId = definition.triggerId.trim();
    const target = definition.target
      ? definition.target.kind === 'pet'
        ? { kind: 'pet' as const, petId: definition.target.petId.trim() }
        : {
          kind: 'event_payload' as const,
          path: validateTemplatePath(definition.target.path, `Trigger "${definition.triggerId}" target path`),
          ...(definition.target.allowedPetIds === undefined ? {} : { allowedPetIds: definition.target.allowedPetIds.map((petId) => petId.trim()) }),
        }
      : petId === undefined ? undefined : { kind: 'pet' as const, petId: petId.trim() };
    const channelId = definition.channelId.trim();
    if (!channelId) throw new Error(`Trigger "${triggerId}" requires a channelId.`);
    const request = typeof definition.request === 'string'
      ? definition.request.trim()
      : {
        template: definition.request.template.trim(),
        ...(definition.request.context === undefined
          ? {}
          : { context: definition.request.context.map((pathValue) => (
            validateTemplatePath(pathValue, `Trigger "${triggerId}" request context path`)
          )) }),
      };
    if (!triggerId || !target || (target.kind === 'pet' && !target.petId) || (target.kind === 'event_payload' && target.allowedPetIds?.some((petId) => !petId)) || (typeof request === 'string' ? !request : !request.template)) {
      throw new Error('Trigger definitions require triggerId, target, and request.');
    }
    if (typeof request !== 'string') {
      const unmatched = request.template.replace(TEMPLATE_EXPRESSION, '');
      if (unmatched.includes('{{') || unmatched.includes('}}')) {
        throw new Error(`Trigger "${triggerId}" request template contains an invalid expression.`);
      }
      if (request.context
        && new Set(request.context).size !== request.context.length) {
        throw new Error(`Trigger "${triggerId}" request context paths must be unique.`);
      }
    }
    if (target.kind === 'event_payload' && target.allowedPetIds && new Set(target.allowedPetIds).size !== target.allowedPetIds.length) {
      throw new Error(`Trigger "${triggerId}" allowedPetIds must be unique.`);
    }
    if (definitions.has(triggerId)) throw new Error(`Duplicate Trigger triggerId "${triggerId}".`);
    if (definition.source.kind === 'http') {
      if (definition.source.secret.length < 16) {
        throw new Error(`HTTP Trigger "${triggerId}" requires a 16+ character secret.`);
      }
      definitions.set(triggerId, { ...definition, triggerId, target, request, channelId });
      continue;
    }
    if (definition.source.kind === 'github') {
      const event = definition.source.event.trim();
      if (!event || definition.source.secret.length < 16) {
        throw new Error(`GitHub Trigger "${triggerId}" requires an event and a 16+ character secret.`);
      }
      if (definition.source.action !== undefined && !definition.source.action.trim()) {
        throw new Error(`GitHub Trigger "${triggerId}" action must not be empty.`);
      }
      definitions.set(triggerId, {
        ...definition,
        triggerId,
        target,
        request,
        channelId,
        source: {
          ...definition.source,
          event,
          ...(definition.source.action === undefined ? {} : { action: definition.source.action.trim() }),
        },
      });
      continue;
    }
    const eventSource = definition.source.eventSource.trim();
    if (!eventSource || (definition.source.type !== undefined && definition.source.typePrefix !== undefined)) {
      throw new Error(
        `Studio event Trigger "${triggerId}" requires eventSource and at most one of type or typePrefix.`,
      );
    }
    if (definition.source.type !== undefined && !definition.source.type.trim()) {
      throw new Error(`Studio event Trigger "${triggerId}" type must not be empty.`);
    }
    if (definition.source.typePrefix !== undefined && !definition.source.typePrefix.trim()) {
      throw new Error(`Studio event Trigger "${triggerId}" typePrefix must not be empty.`);
    }
    definitions.set(triggerId, {
      ...definition,
      triggerId,
      target,
      request,
      channelId,
      source: {
        ...definition.source,
        eventSource,
        ...(definition.source.type === undefined ? {} : { type: definition.source.type.trim() }),
        ...(definition.source.typePrefix === undefined
          ? {}
          : { typePrefix: definition.source.typePrefix.trim() }),
      },
    });
  }
  return definitions;
}

export function createTriggerPlugin(options: CreateTriggerPluginOptions): TriggerPlugin {
  const definitions = parseDefinitions(options.triggers);
  let current: TriggerService | undefined;
  const triggerService = () => {
    if (!current) throw new Error('Trigger Plugin has not started.');
    return current;
  };
  let context: StudioPluginContext | undefined;
  let unsubscribeEvents: (() => void) | undefined;
  let unsubscribeMutations: (() => void) | undefined;
  let unregisterRoutes: (() => void) | undefined;
  let removeChannelInputs: (() => void) | undefined;
  let channelInputs: ChannelInputsHook | undefined;

  return {
    name: 'trigger',
    toolkits: [],
    get service() { return triggerService(); },
    start: async (pluginContext) => {
      if (context) throw new Error('Trigger Plugin is already started.');
      // Channel membership is the live Pet's immutable owner in the Studio registry.
      const isLivePet = (channelId: string, petId: string) => pluginContext.listPets()
        .some(pet => pet.petId === petId && pet.channelId === channelId);
      context = pluginContext;
      try {
        const service = new TriggerService(options.store ?? new KyselyTriggerStore(
          await pluginContext.storage.open<TriggerDatabase>(triggerMigrations(pluginContext.storage.dialect)),
        ));
        current = service;
        const rules = service.store.rules;
        // The first Studio rule may be created long after startup.
        removeChannelInputs = pluginContext.hooks.contribute<ChannelInputsHook>(
          options.channel?.pluginName ?? 'channel',
          'inputs',
          (hook) => {
            channelInputs = hook;
            return () => { if (channelInputs === hook) channelInputs = undefined; };
          },
        );
        const requireRoute = async (delivery: TriggerDelivery, revision?: number) => {
          const { triggerId, deliveryId, channelId, targetPetId, request } = delivery;
          if (!channelId || !targetPetId || !request) {
            throw new Error(`Trigger delivery "${deliveryId}" has no retained destination or dispatch input.`);
          }
          const configured = definitions.get(triggerId);
          const managed = configured ? undefined : await rules?.get(triggerId);
          const permitted = configured
            ? configured.channelId === channelId && permitsTargetPetId(configured, targetPetId)
            : managed?.enabled && managed.channelId === channelId && managed.petId === targetPetId
              && (revision === undefined || managed.revision === revision);
          if (!channelInputs || context !== pluginContext) {
            throw new Error(`Trigger "${triggerId}" needs the Channel Plugin, which is not running.`);
          }
          if (!permitted || !isLivePet(channelId, targetPetId)) {
            throw new Error(`Trigger delivery "${deliveryId}" is no longer routable by its current rule.`);
          }
          return { inputs: channelInputs, channelId, targetPetId, request };
        };
        const send = async (delivery: TriggerDelivery, revision?: number) => {
          const { triggerId, deliveryId } = delivery;
          let stage: 'checking' | 'sending' | 'recording' = 'checking';
          let receipt: TriggerDelivery['receipt'];
          try {
            const { inputs, channelId, targetPetId, request } = await requireRoute(delivery, revision);
            stage = 'sending';
            receipt = await inputs.run(channelId, targetPetId, request,
              { kind: 'trigger', id: triggerId }, { idempotencyKey: `trigger:${deliveryId}` });
            stage = 'recording';
            return { delivery: await service.accept(deliveryId, receipt) };
          } catch (cause) {
            const error = asError(cause);
            // Channel may throw after admission while confirming the session. Only
            // the resident port's explicit refusal proves a send was rejected.
            const outcomeUnknown = stage === 'recording' || (stage === 'sending' && error.name !== 'PetDispatchRefusedError');
            const note = error.message.trim() || 'Trigger dispatch failed.';
            return { delivery: await service.fail(deliveryId, note, { outcomeUnknown, receipt }), error };
          }
        };
        const claimAndSend = async (
          { triggerId, channelId }: { triggerId: string; channelId: string },
          idempotencyKey: string,
          targetPetId: string,
          request: string,
          revision?: number,
        ): Promise<{ duplicate: boolean; delivery: TriggerDelivery; error?: Error }> => {
          const claimed = await service.claim(triggerId, idempotencyKey, { channelId, targetPetId, request });
          if (claimed.duplicate) return { duplicate: true, delivery: claimed.delivery };
          return { duplicate: false, ...await send(claimed.delivery, revision) };
        };
        const dispatchDelivery = async (
          definition: ParsedTriggerDefinition,
          idempotencyKey: string,
          input:
            | { kind: 'http'; payload: unknown }
            | { kind: 'github'; event: string; action?: string; deliveryId: string; payload: unknown }
            | { kind: 'studio_event'; event: StudioEvent },
        ) => {
          // A later webhook configuration can shadow a stored Studio rule. Its
          // external caller must never receive that rule's saved dispatch input
          // through an idempotency hit, including on an explicit redelivery.
          if (input.kind !== 'studio_event' && idempotencyKey.trim().startsWith(MANAGED_EVENT_KEY_PREFIX)
            && await rules?.get(definition.triggerId)) {
            throw new Error('This delivery key is reserved for a Studio rule.');
          }
          const envelope = buildTriggerRequestEnvelope(definition, input);
          const targetPetId = resolveTargetPetId(definition, envelope);
          const request = buildTriggerRequest(definition, input);
          return claimAndSend(definition, idempotencyKey, targetPetId, request);
        };
        unsubscribeEvents = pluginContext.subscribe(async (event) => {
          if (context !== pluginContext) return;
          const payload = event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
            ? event.payload as Record<string, unknown> : undefined;
          // Producer sequences survive restarts. Otherwise use Studio's unique event ID.
          const suffix = typeof payload?.sequence === 'number' || typeof payload?.sequence === 'string'
            ? String(payload.sequence)
            : event.eventId;
          const identity = `${event.source}:${event.type}:${suffix}`;
          for (const definition of definitions.values()) {
            if (definition.source.kind !== 'studio_event'
              || !matchesStudioEvent(definition.source, event)) continue;
            try {
              await dispatchDelivery(definition, `studio:${identity}`, { kind: 'studio_event', event });
            } catch {
              // A missing template path or invalid dynamic target is local to one rule.
              console.error('[trigger] could not process Studio event for rule', definition.triggerId);
            }
          }
          const scope = managedEventScope(event);
          if (!scope || !rules) return;
          for (const rule of await rules.list(scope)) {
            // An installed definition always owns its ID, even if added after a Studio rule.
            if (definitions.has(rule.triggerId) || !rule.enabled || rule.source !== scope.source
              || rule.channelId !== scope.channelId) continue;
            try {
              // Managed text is literal. Never render a template or append event data.
              await claimAndSend(rule, MANAGED_EVENT_KEY_PREFIX + identity, rule.petId, rule.request, rule.revision);
            } catch {
              console.error('[trigger] could not process Studio event for rule', rule.triggerId);
            }
          }
        });
        unsubscribeMutations = service.subscribe(({ delivery, event }) => {
          pluginContext.notify({
            type: `trigger.${event.eventType}`,
            payload: {
              deliveryId: delivery.deliveryId,
              triggerId: delivery.triggerId,
              ...(delivery.channelId === undefined ? {} : { channelId: delivery.channelId }),
              status: delivery.status,
              sequence: event.sequence,
              ...(event.note === undefined ? {} : { note: event.note }),
            },
          });
        });
        await service.recoverInterrupted();
        const route = options.httpRoute;
        if (route !== false) {
          unregisterRoutes = pluginContext.hooks.contribute<StudioHttpRoutesHook>(
            route?.pluginName ?? 'http',
            'routes',
            (routes) => {
              const base = '/triggers';
              const unregister: Array<() => void> = [];
              try {
                unregister.push(routes.register({
                  method: 'GET', path: base,
                  handle: async () => ({
                    kind: 'json',
                    body: {
                      supportsRuleEditing: !!rules,
                      triggers: [
                        ...[...definitions.values()].map(publicDefinition),
                        ...(await rules?.list() ?? []).filter(rule => !definitions.has(rule.triggerId)).map(managedDefinition),
                      ],
                      ...(await service.snapshot()),
                    },
                  }),
                }));
                if (rules) unregister.push(routes.register(managedRuleRoute(rules, definitions, isLivePet)));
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
                unregister.push(routes.register({
                  method: 'POST', path: `${base}/invoke`, authorization: 'route',
                  handle: async ({ headers, readJson }) => {
                    try {
                      const value = await readJson() as Record<string, unknown>;
                      if (!value || typeof value !== 'object'
                        || typeof value.triggerId !== 'string'
                        || typeof value.idempotencyKey !== 'string'
                        || !('payload' in value)) {
                        throw new Error('Trigger request requires triggerId, idempotencyKey, and payload.');
                      }
                      const definition = definitions.get(value.triggerId);
                      const secret = readTriggerSecret(headers.authorization);
                      if (!definition || definition.source.kind !== 'http'
                        || !secret || !secureEqual(secret, definition.source.secret)) {
                        return { kind: 'json', status: 401, body: { error: 'Unauthorized.' } };
                      }
                      try {
                        JSON.stringify(value.payload);
                        const result = await dispatchDelivery(definition, value.idempotencyKey, { kind: 'http', payload: value.payload });
                        return result.error
                          ? { kind: 'json', status: 422, body: { error: result.error.message, delivery: result.delivery } }
                          : { kind: 'json', status: result.duplicate ? 200 : 202, body: { duplicate: result.duplicate, delivery: result.delivery } };
                      } catch (error) {
                        return { kind: 'json', status: 422, body: { error: asError(error).message } };
                      }
                    } catch (error) {
                      return { kind: 'json', status: 400, body: { error: asError(error).message } };
                    }
                  },
                }));
                unregister.push(routes.register({
                  method: 'POST', path: `${base}/github`, authorization: 'route',
                  handle: async ({ headers, readText }) => {
                    const body = await readText();
                    const event = readHeaderValue(headers['x-github-event']);
                    const deliveryId = readHeaderValue(headers['x-github-delivery']);
                    if (!event || !deliveryId) {
                      return { kind: 'json', status: 400, body: { error: 'GitHub webhook requires X-GitHub-Event and X-GitHub-Delivery.' } };
                    }
                    const githubDefinitions = [...definitions.values()].filter((definition): definition is (
                      ParsedTriggerDefinition & { source: GitHubTriggerSource }
                    ) => definition.source.kind === 'github');
                    const signedDefinitions = githubDefinitions.filter((definition) => (
                      verifyGitHubSignature(body, headers['x-hub-signature-256'], definition.source.secret)
                    ));
                    if (!signedDefinitions.length) {
                      return { kind: 'json', status: 401, body: { error: 'Invalid GitHub webhook signature.' } };
                    }
                    let payload: unknown;
                    try {
                      payload = JSON.parse(body) as unknown;
                    } catch {
                      return { kind: 'json', status: 400, body: { error: 'GitHub webhook payload must be valid JSON.' } };
                    }
                    const payloadRecord = payload && typeof payload === 'object' && !Array.isArray(payload)
                      ? payload as Record<string, unknown>
                      : undefined;
                    const action = typeof payloadRecord?.action === 'string'
                      ? payloadRecord.action
                      : undefined;
                    const matching = signedDefinitions.filter((definition) => (
                      definition.source.event === event
                      && (definition.source.action === undefined || definition.source.action === action)
                    ));
                    if (!matching.length) {
                      return { kind: 'json', status: 202, body: { ignored: true } };
                    }
                    const deliveries = [];
                    let failed = false;
                    for (const definition of matching) {
                      try {
                        const result = await dispatchDelivery(definition, deliveryId, {
                          kind: 'github', event, action, deliveryId, payload,
                        });
                        if (result.error) failed = true;
                        deliveries.push(result.delivery);
                      } catch {
                        failed = true;
                        console.error('[trigger] could not process GitHub event for rule', definition.triggerId);
                      }
                    }
                    return {
                      kind: 'json',
                      status: failed ? 422 : 202,
                      body: { ignored: false, deliveries },
                    };
                  },
                }));
                unregister.push(routes.register({
                  method: 'POST', path: `${base}/control`,
                  handle: async ({ readJson }) => {
                    try {
                      const value = await readJson();
                      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Trigger control request must be an object.');
                      const input = value as Record<string, unknown>;
                      if ((input.action !== 'retry' && input.action !== 'redeliver')
                        || typeof input.deliveryId !== 'string'
                        || Object.keys(input).some((key) => key !== 'action' && key !== 'deliveryId')) {
                        throw new Error('Trigger control requires action "retry" or "redeliver" and deliveryId.');
                      }
                      const prior = await service.getDelivery(input.deliveryId);
                      if (!prior) throw new Error(`Unknown Trigger delivery "${input.deliveryId}".`);
                      await requireRoute(prior);
                      const delivery = input.action === 'retry'
                        ? await service.retry(input.deliveryId)
                        : await service.redeliver(input.deliveryId);
                      const result = await send(delivery);
                      return result.error
                        ? { kind: 'json', status: 422, body: { error: result.error.message, delivery: result.delivery } }
                        : { kind: 'json', status: 202, body: { delivery: result.delivery } };
                    } catch (error) {
                      return { kind: 'json', status: 409, body: { error: asError(error).message } };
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
      } catch (error) {
        context = undefined;
        unsubscribeEvents?.();
        unsubscribeEvents = undefined;
        unsubscribeMutations?.();
        unsubscribeMutations = undefined;
        unregisterRoutes?.();
        unregisterRoutes = undefined;
        removeChannelInputs?.();
        removeChannelInputs = undefined;
        current = undefined;
        throw error;
      }
    },
    stop: async () => {
      context = undefined;
      unsubscribeEvents?.();
      unsubscribeEvents = undefined;
      unsubscribeMutations?.();
      unsubscribeMutations = undefined;
      unregisterRoutes?.();
      unregisterRoutes = undefined;
      removeChannelInputs?.();
      removeChannelInputs = undefined;
      current = undefined;
    },
  };
}

function parseSource(
  input: unknown,
  index: number,
): HttpTriggerSource | StudioEventTriggerSource | GitHubTriggerSource {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(`Trigger Plugin triggers[${index.toString()}].source must be an object.`);
  }
  const source = input as Record<string, unknown>;
  if (source.kind === 'http') {
    const unknown = Object.keys(source).find((key) => !new Set(['kind', 'secretEnv']).has(key));
    if (unknown || typeof source.secretEnv !== 'string') {
      throw new Error(`HTTP Trigger source at triggers[${index.toString()}] requires only kind and secretEnv.`);
    }
    const secret = process.env[source.secretEnv];
    if (!secret) throw new Error(`Trigger Plugin environment variable "${source.secretEnv}" is not set.`);
    return { kind: 'http', secret };
  }
  if (source.kind === 'studio_event') {
    const unknown = Object.keys(source).find((key) => (
      !new Set(['kind', 'eventSource', 'type', 'typePrefix']).has(key)
    ));
    if (unknown || typeof source.eventSource !== 'string'
      || (source.type !== undefined && typeof source.type !== 'string')
      || (source.typePrefix !== undefined && typeof source.typePrefix !== 'string')) {
      throw new Error(
        `Studio event Trigger source at triggers[${index.toString()}] requires kind, eventSource, and optional type or typePrefix.`,
      );
    }
    return {
      kind: 'studio_event',
      eventSource: source.eventSource,
      ...(typeof source.type === 'string' ? { type: source.type } : {}),
      ...(typeof source.typePrefix === 'string' ? { typePrefix: source.typePrefix } : {}),
    };
  }
  if (source.kind === 'github') {
    const unknown = Object.keys(source).find((key) => (
      !new Set(['kind', 'secretEnv', 'event', 'action']).has(key)
    ));
    if (unknown || typeof source.secretEnv !== 'string' || typeof source.event !== 'string'
      || (source.action !== undefined && typeof source.action !== 'string')) {
      throw new Error(
        `GitHub Trigger source at triggers[${index.toString()}] requires kind, secretEnv, event, and optional action.`,
      );
    }
    const secret = process.env[source.secretEnv];
    if (!secret) throw new Error(`Trigger Plugin environment variable "${source.secretEnv}" is not set.`);
    return {
      kind: 'github',
      secret,
      event: source.event,
      ...(typeof source.action === 'string' ? { action: source.action } : {}),
    };
  }
  throw new Error(
    `Trigger Plugin triggers[${index.toString()}].source kind must be "http", "github", or "studio_event".`,
  );
}

export function createStudioPlugin(value: Record<string, unknown> | undefined): TriggerPlugin {
  const options = value ?? {};
  const allowed = new Set(['triggers', 'httpRoute', 'channel']);
  const unknown = Object.keys(options).find((key) => !allowed.has(key));
  if (unknown) throw new Error(`Trigger Plugin option "${unknown}" is not supported.`);
  if (!Array.isArray(options.triggers)) throw new Error('Trigger Plugin option "triggers" must be an array.');
  const triggers = options.triggers.map((input, index) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error(`Trigger Plugin triggers[${index.toString()}] must be an object.`);
    }
    const definition = input as Record<string, unknown>;
    const definitionAllowed = new Set(['triggerId', 'petId', 'target', 'channelId', 'request', 'source']);
    const definitionUnknown = Object.keys(definition).find((key) => !definitionAllowed.has(key));
    if (definitionUnknown) {
      throw new Error(
        `Trigger Plugin triggers[${index.toString()}] option "${definitionUnknown}" is not supported.`,
      );
    }
    const target = parseInstalledTarget(definition.target, index);
    const petId = typeof definition.petId === 'string' ? definition.petId : undefined;
    if (typeof definition.triggerId !== 'string'
      || target === null || (target === undefined && petId === undefined)
      || !isInstalledTriggerRequest(definition.request, index)
      || typeof definition.channelId !== 'string') {
      throw new Error(
        `Trigger Plugin triggers[${index.toString()}] requires triggerId, target, channelId, request, and source.`,
      );
    }
    return {
      triggerId: definition.triggerId,
      ...(target ? { target } : { petId }),
      channelId: definition.channelId,
      request: definition.request,
      source: parseSource(definition.source, index),
    };
  });
  const httpRoute = options.httpRoute;
  if (httpRoute !== undefined && httpRoute !== false
    && (!httpRoute || typeof httpRoute !== 'object' || Array.isArray(httpRoute)
      || Object.keys(httpRoute).some((key) => key !== 'pluginName')
      || ('pluginName' in httpRoute && typeof httpRoute.pluginName !== 'string'))) {
    throw new Error('Trigger Plugin option "httpRoute" must be false or a route object.');
  }
  const channel = options.channel;
  if (channel !== undefined
    && (!channel || typeof channel !== 'object' || Array.isArray(channel)
      || Object.keys(channel).some((key) => key !== 'pluginName')
      || ('pluginName' in channel && typeof channel.pluginName !== 'string'))) {
    throw new Error('Trigger Plugin option "channel" must be an object with an optional pluginName.');
  }
  return createTriggerPlugin({
    triggers,
    ...(channel !== undefined ? { channel: channel as { pluginName?: string } } : {}),
    ...(httpRoute !== undefined
      ? { httpRoute: httpRoute as false | { pluginName?: string } }
      : {}),
  });
}

function parseInstalledTarget(value: unknown, index: number): TriggerTarget | null | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const target = value as Record<string, unknown>;
  if (target.kind === 'pet' && typeof target.petId === 'string' && Object.keys(target).every((key) => key === 'kind' || key === 'petId')) {
    return { kind: 'pet', petId: target.petId };
  }
  if (target.kind === 'event_payload' && typeof target.path === 'string'
    && (target.allowedPetIds === undefined || (Array.isArray(target.allowedPetIds) && target.allowedPetIds.every((petId) => typeof petId === 'string')))
    && Object.keys(target).every((key) => key === 'kind' || key === 'path' || key === 'allowedPetIds')) {
    return {
      kind: 'event_payload', path: target.path,
      ...(target.allowedPetIds === undefined ? {} : { allowedPetIds: target.allowedPetIds as string[] }),
    };
  }
  throw new Error(`Trigger Plugin triggers[${index.toString()}].target must be a pet or event_payload target.`);
}

function isInstalledTriggerRequest(value: unknown, index: number): value is TriggerRequest {
  if (typeof value === 'string') return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  const unknown = Object.keys(request).find((key) => !new Set(['template', 'context']).has(key));
  if (unknown || typeof request.template !== 'string'
    || (request.context !== undefined
      && (!Array.isArray(request.context)
        || request.context.some((pathValue) => typeof pathValue !== 'string')))) {
    throw new Error(
      `Trigger Plugin triggers[${index.toString()}].request must be a string or contain only template and string context paths.`,
    );
  }
  return true;
}
