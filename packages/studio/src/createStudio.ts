import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import { parseDeliverables } from '@pinpawo/agent-contracts';
import { allocatePetSessionId, snapshotInvocationContextResult, type PetCredentialSource } from 'pinpawo/host-runtime';
import { copyPetInvocationScope } from './dispatch/petInvocationContext';

import {
  StudioPetUnavailableError,
  type Studio,
  type StudioEvent,
  type StudioEventInput,
  type StudioPetSessions,
  type StudioPlugin,
  type StudioPluginContext,
  type StudioContextProvider,
  type StudioModels,
} from './studioContract';
import type {
  StudioDispatchReceipt,
  StudioDispatchInput,
} from './studioInvocation';
import type { StudioPetAssembler, StudioPetDefinition, StudioPetRegistration } from './types';
import { StudioEventBus } from './studioEventBus';
import { StudioPluginHookRegistry } from './studioPluginHooks';
import { createStudioStorage, type StudioStorageConfig } from './storage/studioStorage';
import { StudioClients } from './clients/studioClients';
import { KyselyClientStore, type ClientDatabase } from './clients/store/kysely';
import { KyselyPetStore, type PetDatabase } from './pets/store/kysely';
import { StudioPetError, StudioPetRegistry, type LiveStudioPet } from './pets/studioPets';
import type { AttachPetHead } from './pets/petInstance';
import { StudioPetCredentialVault } from './pets/petCredentials';
import { studioCoreMigrations } from './storage/coreMigrations';

export type CreateStudioInput = {
  studioId: string;
  /** The definitions this Studio may create Pets from. */
  definitions: StudioPetDefinition[];
  /** Builds one Pet's runtime; Studio calls it for each active Pet and for each Pet it creates. */
  assemblePet: StudioPetAssembler;
  /** Optional custom Timeline subscription for each active Pet. */
  subscribePetTimeline?: AttachPetHead;
  plugins?: StudioPlugin[];
  /** Where Plugins keep their data. Defaults to an in-memory SQLite database. */
  storage?: StudioStorageConfig;
  /** Model profiles Plugins may call directly. Without them, `models.resolve` throws. */
  models?: StudioModels;
  /** The Studio's 32-byte credentials key. Without it Pet credentials are locked. */
  credentialsKey?: Uint8Array;
};

export type PreparedStudio = {
  studio: Studio;
  /** Read-only resident snapshots for the composing Head; never a scheduling authority. */
  listDispatchQueues: StudioPluginContext['listDispatchQueues'];
  /** Decrypts a Pet's credentials; only for the composing Host, never for Plugins. */
  credentialSource: PetCredentialSource;
  /** Resolve a trusted invocation's Plugin context for the composing Host. */
  resolveInvocationContext: StudioContextProvider;
  /** Read the owning Channel's execution-directory binding. */
  getChannelWorkdir: (channelId: string) => Promise<string | undefined>;
  /** Assemble the Studio's active Pets. Idempotent; activatePlugins runs it first. */
  restorePets: () => Promise<void>;
  /** Start Plugin lifecycles after the composing Host has opened interaction transports. */
  activatePlugins: () => Promise<void>;
};

/** Prepare the Studio registry without running executable Plugin lifecycles. */
export function prepareStudio(input: CreateStudioInput): PreparedStudio {
  // Keep the exported Timeline callback at the compatibility boundary; each
  // PetInstance owns its lifetime just like the composing Host's Head.
  return prepareStudioWithHead(input, input.subscribePetTimeline);
}

/** Host composition entry; not part of the published Studio contract. */
export function prepareStudioWithHead(input: CreateStudioInput, attachHead?: AttachPetHead): PreparedStudio {
  const plugins = input.plugins ?? [];
  const pluginNames = new Set<string>();
  for (const plugin of plugins) {
    if (!plugin.name.trim()) throw new Error(`studio "${input.studioId}": plugin name must not be empty`);
    // `studio` is the core's own event source and storage owner.
    if (plugin.petChannels && plugin.name !== 'channel') throw new Error('Only the Channel Plugin may validate Pet ownership.');
    if (plugin.name === 'studio') throw new Error(`studio "${input.studioId}": plugin name "studio" is reserved`);
    if (pluginNames.has(plugin.name)) {
      throw new Error(`studio "${input.studioId}": duplicate plugin "${plugin.name}"`);
    }
    pluginNames.add(plugin.name);
  }

  const eventBus = new StudioEventBus();
  const idempotencyRecords = new Map<string, Promise<StudioDispatchReceipt>>();
  const pluginHooks = new StudioPluginHookRegistry();
  const contextProviders = new Map<string, { owner: string; provide: StudioContextProvider }>();
  // Remember ownership after unregister so a missing provider cannot silently
  // remove context or be replaced by a different Plugin during this lifecycle.
  const contextProviderOwners = new Map<string, string>();
  for (const plugin of plugins) {
    for (const namespace of plugin.contextNamespaces ?? []) {
      if (typeof namespace !== 'string' || !namespace.trim() || namespace !== namespace.trim()) {
        throw new Error('Context provider namespace must be non-empty and trimmed.');
      }
      if (pluginNames.has(namespace) && namespace !== plugin.name) {
        throw new Error(`Context namespace "${namespace}" is reserved for Plugin "${namespace}".`);
      }
      if (contextProviderOwners.has(namespace)) throw new Error(`Context namespace "${namespace}" is declared more than once.`);
      contextProviderOwners.set(namespace, plugin.name);
    }
  }
  const storage = createStudioStorage(input.storage ?? { kind: 'sqlite', path: ':memory:' });
  let coreDb: Promise<Kysely<unknown>> | undefined;
  const openCore = async <DB>() => {
    coreDb ??= storage.open<unknown>('studio', studioCoreMigrations);
    coreDb.catch(() => { coreDb = undefined; });
    return (await coreDb) as Kysely<DB>;
  };
  const clients = new StudioClients(async () => new KyselyClientStore(await openCore<ClientDatabase>()));
  const models: StudioModels = input.models ?? {
    resolve: () => { throw new Error(`studio "${input.studioId}" has no model profiles.`); },
  };
  const startedPlugins: StudioPlugin[] = [];
  let activationPromise: Promise<void> | null = null;
  let shutdownPromise: Promise<void> | null = null;
  let eventBusClosed = false;
  let stopped = false;

  const lifecycleObservers = new Map<string, () => void>();
  const petStore = async () => new KyselyPetStore(await openCore<PetDatabase>());
  const credentials = new StudioPetCredentialVault({ store: petStore, key: input.credentialsKey });
  const channelStorage = {
    dialect: storage.dialect,
    open: <DB>(migrations: Parameters<typeof storage.open<DB>>[1]) => storage.open<DB>('channel', migrations),
  };
  const channelPort = () => {
    const channel = plugins.find(plugin => plugin.name === 'channel');
    if (!channel?.petChannels) throw new StudioPetError('The Channel Plugin is required to own Pet instances.', 'invalid');
    return channel.petChannels;
  };
  const getChannelWorkdir = (channelId: string) => channelPort().getChannelWorkdir(channelId, channelStorage);
  const registry = new StudioPetRegistry({
    studioId: input.studioId,
    store: petStore,
    credentials,
    definitions: input.definitions,
    assemble: input.assemblePet,
    attachHead,
    requireChannel: async (channelId) => {
      await channelPort().requireChannel(channelId, channelStorage);
    },
    onLive: (pet) => lifecycleObservers.set(pet.registration.petId, observeDispatchLifecycle(pet)),
    onClosed: (petId) => {
      lifecycleObservers.get(petId)?.();
      lifecycleObservers.delete(petId);
    },
    onChange: (type, pet) => notify({ type, source: 'studio', occurredAt: new Date().toISOString(), payload: { pet } }),
  });

  function listPets(): StudioPetRegistration[] {
    return registry.listLive().map(({ registration }) => ({ ...registration }));
  }

  function listDispatchQueues() {
    return registry.listLive().map(({ registration, runtime }) => ({
      petId: registration.petId,
      ...runtime.dispatch.getQueueSnapshot(),
    }));
  }

  const petSessionPort = (petId: string) => {
    const port = registry.getLive(petId)?.runtime.sessions;
    if (!port) throw new StudioPetUnavailableError(petId);
    return port;
  };
  const petSessions: StudioPetSessions = {
    history: async (petId, sessionId, query) => {
      const port = petSessionPort(petId);
      if (!port.history) {
        throw Object.assign(new Error('Session history paging is unsupported.'), { code: 'history_unsupported' });
      }
      return port.history(sessionId, query);
    },
    snapshot: async (petId, sessionId, options) => petSessionPort(petId).snapshot(sessionId, options),
    observe: async (petId, sessionId, listener, options) => petSessionPort(petId).observe(sessionId, listener, options),
  };

  function notify(event: Omit<StudioEvent, 'eventId'> & { eventId?: string }): void {
    eventBus.publish({ ...event, eventId: event.eventId ?? randomUUID() });
  }

  function observeDispatchLifecycle(pet: LiveStudioPet): () => void {
    return pet.runtime.dispatch.onDispatchLifecycle((event) => {
      notify({
        type: `dispatch.${event.state}`,
        source: 'resident-pet',
        topic: pet.registration.petId,
        occurredAt: new Date().toISOString(),
        payload: {
          invocationId: event.dispatchId,
          ...(event.resumesDispatchId ? { resumesInvocationId: event.resumesDispatchId } : {}),
          petId: pet.registration.petId,
          request: event.request,
          ...(event.requestId ? { requestId: event.requestId } : {}),
          ...(event.sessionId ? { sessionId: event.sessionId } : {}),
          ...(event.origin ? { origin: { ...event.origin } } : {}),
          ...(event.scope ? { scope: { ...event.scope } } : {}),
          ...(event.pendingInterrupt ? { pendingInterrupt: event.pendingInterrupt } : {}),
          ...(event.reply !== undefined ? { reply: event.reply } : {}),
          ...(event.message ? { message: structuredClone(event.message) } : {}),
          ...(event.error ? { error: event.error } : {}),
        },
      });
    });
  }

  // Host composition supplies this resolver to resident runtimes. Plugins own
  // their own context; dispatch itself transports no prompt content.
  const resolveInvocationContext: StudioContextProvider = async (target) => {
    if (stopped) throw new Error(`studio "${input.studioId}": already shut down`);
    const namespace = target.scope.namespace;
    const owner = contextProviderOwners.get(namespace);
    const provider = contextProviders.get(namespace);
    if (owner && !provider) throw new Error(`Context provider for "${namespace}" is unavailable.`);
    if (!provider) return undefined;
    const snapshot = Object.freeze({
      petId: target.petId,
      ...(target.request !== undefined ? { request: target.request } : {}),
      ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      scope: Object.freeze({ ...target.scope }),
    });
    const sections = await provider.provide(snapshot);
    if (stopped) throw new Error(`studio "${input.studioId}": already shut down`);
    if (contextProviders.get(namespace) !== provider) throw new Error(`Context provider for "${namespace}" is unavailable.`);
    return snapshotInvocationContextResult(sections);
  };

  async function dispatch(
    request: StudioDispatchInput,
    source?: string,
  ): Promise<StudioDispatchReceipt> {
    if (stopped) throw new Error(`studio "${input.studioId}": already shut down`);
    // Snapshot the complete Plugin request before asynchronous admission.
    const petId = request.petId;
    if (request.kind === 'review') {
      const { sessionId, requestId, interruptId, value } = request;
      const answer = { requestId, interruptId, value: structuredClone(value) };
      const port = registry.getLive(petId)?.runtime.dispatch;
      if (!port) throw new StudioPetUnavailableError(petId);
      const invocationId = randomUUID();
      await port.dispatch({ kind: 'review', sessionId, answer, dispatchId: invocationId });
      notify({
        type: 'dispatch.accepted', source: 'studio', occurredAt: new Date().toISOString(),
        payload: { kind: 'review', invocationId, petId, sessionId, requestId, producer: source ?? 'studio' },
      });
      return Object.freeze({ petId, invocationId });
    }
    if (request.kind === 'stop') {
      const { signal, replacement } = request;
      signal?.throwIfAborted();
      const target = { ...request.target, scope: copyPetInvocationScope(request.target.scope) };
      if (!source || contextProviderOwners.get(target.scope.namespace) !== source || !contextProviders.has(target.scope.namespace)) {
        throw new Error('Only the active Studio Plugin that owns this scope can stop its dispatch.');
      }
      const port = registry.getLive(petId)?.runtime.dispatch;
      if (!port) throw new StudioPetUnavailableError(petId);
      const invocationId = replacement ? randomUUID() : target.dispatchId;
      if (replacement && replacement.origin.namespace !== target.scope.namespace) throw new Error('Replacement origin must match its scope.');
      await port.dispatch({
        kind: 'stop', target, signal,
        ...(replacement ? { replacement: {
          request: replacement.request, dispatchId: invocationId, origin: copyPetInvocationScope(replacement.origin),
          sourceMessageId: replacement.origin.id,
          ...(replacement.attachments ? { attachments: parseDeliverables(replacement.attachments) } : {}),
        } } : {}),
      });
      if (replacement) notify({
        type: 'dispatch.accepted', source: 'studio', occurredAt: new Date().toISOString(),
        payload: { invocationId, petId, request: replacement.request, producer: source },
      });
      return Object.freeze({ petId, invocationId });
    }
    const signal = request.signal;
    signal?.throwIfAborted();
    const requestText = request.request;
    const attachments = request.attachments === undefined ? undefined : parseDeliverables(request.attachments);
    const suppliedIdempotencyKey = request.idempotencyKey;
    const metadata = request.metadata ? Object.freeze(structuredClone(request.metadata)) : undefined;
    const session = request.session ? { ...request.session } : undefined;
    const scope = request.scope ? { ...request.scope } : undefined;
    const origin = request.origin ? copyPetInvocationScope(request.origin) : undefined;
    if (origin && (!scope || origin.namespace !== scope.namespace)) throw new Error('Dispatch origin requires a matching scope namespace.');
    const delivery = request.delivery;
    if (delivery !== undefined && delivery !== 'interrupt' && delivery !== 'idle-only') throw new Error('Unsupported dispatch delivery.');
    if (delivery && (!session?.id || !scope)) {
      throw new Error(delivery === 'interrupt'
        ? 'Interrupt delivery requires an explicit session and scope.'
        : 'Idle-only delivery requires an explicit session and scope.');
    }
    await registry.restore();
    signal?.throwIfAborted();
    if (stopped) throw new Error(`studio "${input.studioId}": already shut down`);
    const pet = registry.getLive(petId);
    if (!pet) throw new StudioPetError(`studio "${input.studioId}": unknown petId "${petId}"`, 'not_found');

    const idempotencyKey = suppliedIdempotencyKey?.trim();
    if (suppliedIdempotencyKey !== undefined && !idempotencyKey) {
      throw new Error('Studio dispatch idempotencyKey must not be empty.');
    }
    const idempotencyRecordKey = idempotencyKey
      ? JSON.stringify([source ?? 'studio', petId, idempotencyKey])
      : null;
    const existing = idempotencyRecordKey
      ? idempotencyRecords.get(idempotencyRecordKey)
      : undefined;
    if (existing) return existing;

    // Reserve before awaiting the port: simultaneous deliveries share one
    // admission. Failed admissions release the reservation, in this domain.
    const admission = Promise.resolve().then(async () => {
      signal?.throwIfAborted();
      const invocationId = randomUUID();

      if (scope) {
        if (source && pluginNames.has(scope.namespace) && source !== scope.namespace) {
          throw new Error(`Plugin "${source}" cannot dispatch in context namespace "${scope.namespace}" owned by another Plugin.`);
        }
        const owner = contextProviderOwners.get(scope.namespace);
        if (owner && source && source !== owner) {
          throw new Error(`Plugin "${source}" cannot dispatch in context namespace "${scope.namespace}" owned by "${owner}".`);
        }
        if (owner && !contextProviders.has(scope.namespace)) throw new Error(`Context provider for "${scope.namespace}" is unavailable.`);
      }

      console.log(
        `[studio] dispatch petId=${petId} source=${source ?? 'studio'} invocation=${invocationId}`,
      );
      signal?.throwIfAborted();
      await pet.runtime.dispatch.dispatch({
        kind: 'work',
        request: requestText,
        ...(signal ? { signal } : {}),
        ...(attachments?.length ? { attachments } : {}),
        dispatchId: invocationId,
        ...(session ? { session } : {}),
        ...(scope ? { scope } : {}),
        ...(origin ? { origin } : {}),
        ...(origin?.namespace === 'channel' ? { sourceMessageId: origin.id } : {}),
        ...(delivery ? { delivery } : {}),
      });

      const receipt: StudioDispatchReceipt = Object.freeze({
        petId,
        invocationId,
        ...(metadata ? { metadata } : {}),
      });
      notify({
        type: 'dispatch.accepted',
        source: 'studio',
        occurredAt: new Date().toISOString(),
        payload: {
          invocationId,
          petId,
          request: requestText,
          producer: source ?? 'studio',
        },
      });
      return receipt;
    });
    if (idempotencyRecordKey) idempotencyRecords.set(idempotencyRecordKey, admission);
    try { return await admission; }
    catch (error) {
      if (idempotencyRecordKey && idempotencyRecords.get(idempotencyRecordKey) === admission) idempotencyRecords.delete(idempotencyRecordKey);
      throw error;
    }
  }

  function buildPluginContext(plugin: StudioPlugin): StudioPluginContext {
    return {
      dispatch: (request) => dispatch(request, plugin.name),
      registerContextProvider: (namespace, provide) => {
        if (stopped) throw new Error(`studio "${input.studioId}": already shut down`);
        if (typeof namespace !== 'string' || !namespace.trim() || namespace !== namespace.trim()) {
          throw new Error('Context provider namespace must be non-empty and trimmed.');
        }
        if (typeof provide !== 'function') throw new Error('Context provider must be a function.');
        if (pluginNames.has(namespace) && namespace !== plugin.name) {
          throw new Error(`Context namespace "${namespace}" is reserved for Plugin "${namespace}".`);
        }
        const owner = contextProviderOwners.get(namespace);
        if (!owner || owner !== plugin.name) throw new Error(`Context namespace "${namespace}" is not declared by Plugin "${plugin.name}".`);
        if (contextProviders.has(namespace)) throw new Error(`Context provider for "${namespace}" is already registered.`);
        const entry = { owner: plugin.name, provide };
        contextProviders.set(namespace, entry);
        return () => { if (contextProviders.get(namespace) === entry) contextProviders.delete(namespace); };
      },
      allocateSessionId: allocatePetSessionId,
      notify: (event: StudioEventInput) => notify({
        ...event,
        source: plugin.name,
        occurredAt: new Date().toISOString(),
      }),
      subscribe: (handler, filter) => eventBus.subscribe(handler, filter, plugin.name),
      listPets,
      pets: registry,
      listDispatchQueues,
      petSessions,
      hooks: pluginHooks.contextFor(plugin.name),
      clients,
      models,
      storage: {
        dialect: storage.dialect,
        open: (migrations) => storage.open(plugin.name, migrations),
      },
    };
  }

  async function stopStartedPlugins(): Promise<void> {
    for (const plugin of startedPlugins.splice(0).reverse()) {
      eventBus.releaseOwner(plugin.name);
      try {
        await plugin.stop?.();
      } catch (error) {
        console.error(
          `[studio] plugin "${plugin.name}" failed to stop:`,
          error instanceof Error ? error.message : error,
        );
      } finally {
        for (const [namespace, provider] of contextProviders) {
          if (provider.owner === plugin.name) contextProviders.delete(namespace);
        }
        eventBus.releaseOwner(plugin.name);
        pluginHooks.releasePlugin(plugin.name);
      }
    }
  }

  async function closeCore(): Promise<void> {
    if (eventBusClosed) return;
    eventBusClosed = true;
    // After every Plugin stopped: nothing dispatches any more.
    await registry.close();
    await eventBus.close();
    idempotencyRecords.clear();
    contextProviders.clear();
    contextProviderOwners.clear();
    // After every Plugin stopped: none of them may still be writing.
    await storage.close().catch((error: unknown) => {
      console.error('[studio] storage failed to close:', error instanceof Error ? error.message : error);
    });
  }

  async function activatePlugins(): Promise<void> {
    if (activationPromise) return activationPromise;
    if (stopped) throw new Error(`studio "${input.studioId}": already shut down`);
    const pending = (async () => {
      try {
        await registry.restore();
        for (const plugin of plugins) {
          if (stopped) throw new Error(`studio "${input.studioId}": shutdown during Plugin startup`);
          // Include the currently starting Plugin in rollback: start() may have
          // acquired resources before rejecting.
          startedPlugins.push(plugin);
          await plugin.start(buildPluginContext(plugin));
          for (const namespace of plugin.contextNamespaces ?? []) {
            if (!contextProviders.has(namespace)) throw new Error(`Plugin "${plugin.name}" did not register context provider "${namespace}".`);
          }
        }
        // Every hook a Plugin can contribute to is exposed by now, so work that
        // depends on another Plugin can start without guessing at start order.
        notify({ type: 'plugins.activated', source: 'studio', occurredAt: new Date().toISOString() });
      } catch (error) {
        stopped = true;
        registry.detachHeads();
        await stopStartedPlugins();
        await closeCore();
        throw error;
      }
    })();
    activationPromise = pending;
    return pending;
  }

  async function shutdown(): Promise<void> {
    if (shutdownPromise) return shutdownPromise;
    stopped = true;
    registry.detachHeads();
    const pending = (async () => {
      await activationPromise?.catch(() => undefined);
      await stopStartedPlugins();
      await closeCore();
    })();
    shutdownPromise = pending;
    return pending;
  }

  const studio: Studio = {
    dispatch,
    notify,
    subscribe: (handler, filter) => eventBus.subscribe(handler, filter),
    listPets,
    pets: registry,
    shutdown,
  };
  return { studio, listDispatchQueues, credentialSource: credentials.source, resolveInvocationContext, getChannelWorkdir, restorePets: () => registry.restore(), activatePlugins };
}

/** Create a Studio, assemble its active Pets and activate its Plugins. */
export async function createStudio(input: CreateStudioInput): Promise<Studio> {
  const prepared = prepareStudio(input);
  await prepared.activatePlugins();
  return prepared.studio;
}
