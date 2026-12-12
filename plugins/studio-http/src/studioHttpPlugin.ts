import { timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
} from 'node:http';

import { getRequestListener, type HttpBindings } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { streamSSE, type SSEStreamingApi } from 'hono/streaming';

import {
  parseStudioDispatchRequest,
  StudioClientError,
  StudioPetError,
  type StudioEvent,
  type StudioPlugin,
  type StudioPluginContext,
} from '@pinpawo/studio-core';
import { readWireAuthToken } from 'pinpawo/wire';
import { parseArtifactUri, parseHumanReviewResponse, type HumanReviewResponse } from '@pinpawo/agent-contracts';
import { buildHostRuntimeConfig, createHostArtifactStore, MAX_ARTIFACT_BYTES, type ArtifactStore } from 'pinpawo/host-runtime';

import {
  DEFAULT_MAX_UPLOAD_BYTES,
  DEFAULT_UPLOAD_TIMEOUT_MS,
  prepareArtifactUpload,
  readArtifactUploadMetadata,
  STUDIO_UPLOAD_THREAD_ID,
} from './artifactUpload';
import { HttpRequestError } from './httpRequestError';
import { createJwtVerifier, looksLikeJwt, type StudioHttpJwtIssuer, type StudioHttpJwtOptions } from './jwtIssuers';

const LOOPBACK_HOST = '127.0.0.1' as const;
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_MAX_EVENT_CLIENTS = 100;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const STUDIO_HTTP_ROUTES_HOOK_NAME = 'routes';
const RESERVED_ROUTE_PATHS = new Set([
  '/artifacts/upload',
  '/agent-session/artifacts',
  '/dispatch',
  '/dispatch/queues',
  '/events',
  '/pets',
  '/pets/rename',
  '/pets/close',
  '/pets/reopen',
  '/pets/remove',
  '/pets/records',
  '/pet-credentials',
  '/pet-credentials/remove',
  '/pet-definitions',
  '/me',
  '/me/profile',
  '/pet-sessions/snapshot',
  '/pet-sessions/history',
  '/pet-sessions/events',
  '/pet-sessions/review',
  '/clients',
  '/clients/revoke',
  '/clients/keys',
]);
const DEFAULT_LOCAL_CLIENT_ID = 'local';
/** Built-in routes every authenticated client may use; the rest are for the local token. */
const CLIENT_BUILTIN_ROUTES = new Set(['GET /me', 'POST /me/profile', 'GET /pets', 'GET /agent-session/artifacts']);

/**
 * Who sent an authenticated request. The local Host token is the client with
 * `studio` scope (the global Studio API); every other client key has `client`
 * scope and reaches only routes registered for clients.
 */
export type StudioHttpPrincipal = {
  readonly clientId: string;
  readonly scope: 'studio' | 'client';
};

type StudioHttpEnvironment = { Bindings: HttpBindings; Variables: { principal?: StudioHttpPrincipal } };
type StudioHttpContext = Context<StudioHttpEnvironment>;

export type StudioHttpRouteRequest = {
  readonly url: URL;
  readonly headers: Readonly<IncomingHttpHeaders>;
  /** Exact request text for route-owned signature verification. */
  readText: () => Promise<string>;
  readJson: () => Promise<unknown>;
  /** The authenticated client; absent only on routes with `authorization: 'route'`. */
  readonly principal?: StudioHttpPrincipal;
};

export type StudioHttpRouteResult =
  | { kind: 'json'; body: unknown; status?: number }
  | { kind: 'text'; body: string; contentType?: string; status?: number };

export type StudioHttpRoute = {
  method: string;
  path: string;
  /**
   * `studio` (the default): only the local Host token. `client`: any active
   * Studio client. `route`: no Studio auth; handle() validates the request.
   */
  authorization?: 'studio' | 'client' | 'route';
  handle: (
    request: StudioHttpRouteRequest,
  ) => StudioHttpRouteResult | Promise<StudioHttpRouteResult>;
};

export type StudioHttpRoutesHook = {
  register: (route: StudioHttpRoute) => () => void;
};

export type StudioHttpPluginAddress = {
  readonly host: typeof LOOPBACK_HOST;
  readonly port: number;
};

export type CreateStudioHttpPluginOptions = {
  artifactStore?: Pick<ArtifactStore, 'fetch'> & Partial<Pick<ArtifactStore, 'put'>>;
  /** `0` asks the OS for an ephemeral port. */
  port: number;
  /** The local Host token. It authenticates as the local client, with `studio` scope. */
  authToken: string;
  /** The Studio client the local Host token acts as. Defaults to `local`. */
  localClientId?: string;
  /**
   * Accept JWTs issued by other systems. Each verified token is a client
   * (`<clientPrefix>.<sub>`, `client` scope), registered on first use.
   */
  jwt?: StudioHttpJwtOptions;
  /** Exact HTTP(S) origins allowed to call the Plugin from a browser. */
  allowedOrigins?: readonly string[];
  name?: string;
  maxBodyBytes?: number;
  /** Single-file upload limit, independent of the JSON body limit; at most the store's 100 MiB. */
  maxUploadBytes?: number;
  /** Receive deadline, at most 15 seconds; not a backend storage commit timeout. */
  uploadTimeoutMs?: number;
  maxEventClients?: number;
  heartbeatIntervalMs?: number;
};

/**
 * HTTP forwards dispatch and read-only runtime queue observations without
 * storing entries or deciding admission. Older narrow adapters can omit the
 * observation port; its route then reports unavailable rather than inventing facts.
 */
export type StudioHttpPluginContext = Pick<
  StudioPluginContext,
  'dispatch' | 'listPets' | 'subscribe' | 'hooks'
> & Partial<Pick<StudioPluginContext, 'listDispatchQueues' | 'dispatchReview' | 'petSessions' | 'clients' | 'pets'>>;

export type StudioHttpPlugin = StudioPlugin & {
  address: () => StudioHttpPluginAddress | null;
  start: (context: StudioHttpPluginContext) => Promise<void>;
  stop: () => Promise<void>;
};

export type InstalledStudioHttpPluginEnvironment = {
  workdir: string;
};

type EventClient = {
  stream: SSEStreamingApi;
  close: () => void;
};

function readPositiveInteger(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

function normalizeAllowedOrigins(origins: readonly string[] | undefined): Set<string> {
  const normalized = new Set<string>();
  for (const origin of origins ?? []) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`Studio HTTP Plugin allowed origin is invalid: ${origin}`);
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      || parsed.username
      || parsed.password
      || parsed.pathname !== '/'
      || parsed.search
      || parsed.hash
    ) {
      throw new Error(`Studio HTTP Plugin allowed origin must be an HTTP(S) origin: ${origin}`);
    }
    normalized.add(parsed.origin);
  }
  return normalized;
}

function readOrigin(header: string | undefined): string | null | undefined {
  if (header === undefined) return undefined;
  if (!header.trim() || header === 'null') return null;
  try {
    const parsed = new URL(header);
    return parsed.origin === header ? header : null;
  } catch {
    return null;
  }
}

function readBearerToken(header: string | undefined): string | null {
  const match = header?.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function safeTokenEqual(provided: string, expected: string): boolean {
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  return providedBuffer.length === expectedBuffer.length
    && timingSafeEqual(providedBuffer, expectedBuffer);
}

function readSessionTarget(context: StudioHttpContext): { petId: string; sessionId: string } {
  const petId = context.req.query('petId')?.trim();
  const sessionId = context.req.query('sessionId')?.trim();
  if (!petId || !sessionId) throw new HttpRequestError(400, 'petId and sessionId are required.');
  return { petId, sessionId };
}

/** `timelineLimit`: only the newest timeline entries; absent, the whole timeline. */
function readSessionReadOptions(context: StudioHttpContext): { timelineLimit?: number } {
  const raw = context.req.query('timelineLimit');
  if (raw === undefined) return {};
  const timelineLimit = /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(timelineLimit)) throw new HttpRequestError(400, 'timelineLimit must be a positive integer.');
  return { timelineLimit };
}

/** Only a review answer is accepted; any other Agent Session command is refused. */
function parseSessionReviewBody(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const allowed = ['petId', 'sessionId', 'requestId', 'interruptId', 'value'];
  if (Object.keys(body).some((key) => !allowed.includes(key))) return null;
  const fields = ['petId', 'sessionId', 'requestId', 'interruptId'] as const;
  if (fields.some((field) => typeof body[field] !== 'string' || !(body[field] as string).trim())) return null;
  const answer = body.value;
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return null;
  const record = answer as Record<string, unknown>;
  if (Object.keys(record).length !== 1 || !Array.isArray(record.decisions) || !record.decisions.length) return null;
  const decisions = record.decisions.map(parseHumanReviewResponse);
  if (decisions.some((decision) => decision === null)) return null;
  return {
    petId: (body.petId as string).trim(),
    sessionId: (body.sessionId as string).trim(),
    request: {
      requestId: body.requestId as string,
      interruptId: body.interruptId as string,
      value: { decisions: decisions as HumanReviewResponse[] },
    },
  };
}

function readSessionAccessError(error: unknown): HttpRequestError {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'history_unsupported') return new HttpRequestError(404, 'Not found.');
  if (code === 'history_cursor_unavailable' && error instanceof Error) return new HttpRequestError(409, error.message);
  if (code === 'pet_unavailable') return new HttpRequestError(404, 'Pet is not available.');
  if (code === 'session_not_found') return new HttpRequestError(404, 'Session does not exist for this Pet.');
  // A refused review answer: the Host never took it, so the caller is told now.
  if ((code === 'review_closed' || code === 'session_busy') && error instanceof Error) {
    return new HttpRequestError(409, error.message);
  }
  console.error('[studio-http] session access failed:', error instanceof Error ? error.message : error);
  return new HttpRequestError(500, 'Session access failed.');
}

function readRouteStatus(status: number | undefined): number {
  if (status === undefined) return 200;
  if (!Number.isSafeInteger(status) || status < 200 || status > 599) {
    throw new Error('Studio HTTP route status must be an integer from 200 to 599.');
  }
  return status;
}

function normalizeRoute(route: StudioHttpRoute): StudioHttpRoute {
  const method = route.method.trim().toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    throw new Error('Studio HTTP route method must be GET or POST.');
  }
  let parsed: URL;
  try {
    parsed = new URL(route.path, 'http://studio-http.local');
  } catch {
    throw new Error(`Studio HTTP route path is invalid: ${route.path}`);
  }
  if (
    !route.path.startsWith('/')
    || parsed.origin !== 'http://studio-http.local'
    || parsed.pathname !== route.path
    || parsed.search
    || parsed.hash
    || RESERVED_ROUTE_PATHS.has(parsed.pathname)
  ) {
    throw new Error(`Studio HTTP route must use an unreserved absolute path: ${route.path}`);
  }
  if (typeof route.handle !== 'function') {
    throw new Error('Studio HTTP route must define handle().');
  }
  if (route.authorization !== undefined
    && route.authorization !== 'studio'
    && route.authorization !== 'client'
    && route.authorization !== 'route') {
    throw new Error('Studio HTTP route authorization must be studio, client or route.');
  }
  return {
    ...route,
    method,
    path: parsed.pathname,
    authorization: route.authorization ?? 'studio',
  };
}

function validateJsonContentType(context: StudioHttpContext): void {
  const contentType = context.req.header('content-type');
  if (contentType?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    throw new HttpRequestError(415, 'Content-Type must be application/json.');
  }
}

function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpRequestError(400, 'Request body must contain valid JSON.');
  }
}

async function readJsonBody(context: StudioHttpContext): Promise<unknown> {
  validateJsonContentType(context);
  return parseJsonText(await context.req.text());
}

function noStoreHeaders(context: StudioHttpContext): void {
  context.header('X-Content-Type-Options', 'nosniff');
  context.header('Cache-Control', 'no-store');
}

function methodNotAllowed(context: StudioHttpContext, methods: readonly string[]) {
  context.header('Allow', [...methods, 'OPTIONS'].join(', '));
  return context.json({ error: 'Method not allowed.' }, 405);
}

function jsonResponse(context: StudioHttpContext, status: number, value: unknown): Response {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error('Studio HTTP JSON response is not serializable.');
  const headers = new Headers(context.res.headers);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(`${serialized}\n`, { status, headers });
}

function textResponse(
  context: StudioHttpContext,
  status: number,
  body: string,
  contentType: string,
): Response {
  const headers = new Headers(context.res.headers);
  headers.set('Content-Type', contentType);
  return new Response(body, { status, headers });
}

function listen(server: Server, port: number): Promise<StudioHttpPluginAddress> {
  return new Promise((resolve, reject) => {
    const handleError = (error: Error) => {
      server.off('listening', handleListening);
      reject(error);
    };
    const handleListening = () => {
      server.off('error', handleError);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Studio HTTP Plugin did not expose a TCP address.'));
        return;
      }
      resolve({ host: LOOPBACK_HOST, port: address.port });
    };
    server.once('error', handleError);
    server.once('listening', handleListening);
    server.listen(port, LOOPBACK_HOST);
  });
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  const closed = new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
        reject(error);
        return;
      }
      resolve();
    });
  });
  server.closeAllConnections();
  await closed;
}

/** Create a zero-Toolkit Plugin that projects Studio dispatch/event over loopback HTTP. */
export function createStudioHttpPlugin(options: CreateStudioHttpPluginOptions): StudioHttpPlugin {
  if (!Number.isSafeInteger(options.port) || options.port < 0 || options.port > 65_535) {
    throw new Error('Studio HTTP Plugin port must be an integer from 0 to 65535.');
  }
  if (!options.authToken.trim() || options.authToken.length < 16) {
    throw new Error('Studio HTTP Plugin authToken must contain at least 16 characters.');
  }
  const name = options.name?.trim() || 'http';
  const allowedOrigins = normalizeAllowedOrigins(options.allowedOrigins);
  const maxBodyBytes = readPositiveInteger(
    options.maxBodyBytes,
    DEFAULT_MAX_BODY_BYTES,
    'Studio HTTP Plugin maxBodyBytes',
  );
  const maxEventClients = readPositiveInteger(
    options.maxEventClients,
    DEFAULT_MAX_EVENT_CLIENTS,
    'Studio HTTP Plugin maxEventClients',
  );
  const maxUploadBytes = readPositiveInteger(
    options.maxUploadBytes, DEFAULT_MAX_UPLOAD_BYTES, 'Studio HTTP Plugin maxUploadBytes',
  );
  if (maxUploadBytes > MAX_ARTIFACT_BYTES) {
    throw new Error(`Studio HTTP Plugin maxUploadBytes must not exceed ${MAX_ARTIFACT_BYTES} bytes.`);
  }
  const uploadTimeoutMs = readPositiveInteger(
    options.uploadTimeoutMs, DEFAULT_UPLOAD_TIMEOUT_MS, 'Studio HTTP Plugin uploadTimeoutMs',
  );
  if (uploadTimeoutMs > DEFAULT_UPLOAD_TIMEOUT_MS) {
    throw new Error(`Studio HTTP Plugin uploadTimeoutMs must not exceed ${DEFAULT_UPLOAD_TIMEOUT_MS} ms.`);
  }
  const heartbeatIntervalMs = readPositiveInteger(
    options.heartbeatIntervalMs,
    DEFAULT_HEARTBEAT_INTERVAL_MS,
    'Studio HTTP Plugin heartbeatIntervalMs',
  );
  const localClientId = options.localClientId ?? DEFAULT_LOCAL_CLIENT_ID;
  const verifyJwt = options.jwt === undefined ? undefined : createJwtVerifier(options.jwt);

  let context: StudioHttpPluginContext | undefined;
  let server: Server | undefined;
  let currentAddress: StudioHttpPluginAddress | null = null;
  let unsubscribeEvents: (() => void) | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let unexposeRoutes: (() => void) | undefined;
  let started = false;
  let stopped = false;
  const eventClients = new Set<EventClient>();
  const sessionStreams = new Set<EventClient>();
  let sessionObservers = 0;
  const routes = new Map<string, StudioHttpRoute>();

  const routesHook: StudioHttpRoutesHook = {
    register: (input) => {
      const route = normalizeRoute(input);
      const key = `${route.method} ${route.path}`;
      if (routes.has(key)) throw new Error(`Duplicate Studio HTTP route: ${key}`);
      routes.set(key, route);
      return () => {
        if (routes.get(key) === route) routes.delete(key);
      };
    },
  };

  async function authenticate(token: string | null): Promise<StudioHttpPrincipal | undefined> {
    if (!token) return undefined;
    if (safeTokenEqual(token, options.authToken)) return { clientId: localClientId, scope: 'studio' };
    const clients = context?.clients;
    if (verifyJwt && clients && looksLikeJwt(token)) {
      const identity = await verifyJwt(token);
      if (!identity) return undefined;
      // First use registers the client; a locally revoked client stays refused.
      const client = (await clients.get(identity.clientId)) ?? await clients.ensure(identity);
      return client.revokedAt ? undefined : { clientId: client.clientId, scope: 'client' };
    }
    const client = await clients?.authenticate(token);
    return client ? { clientId: client.clientId, scope: 'client' } : undefined;
  }

  async function broadcastChunk(chunk: string): Promise<void> {
    await Promise.all([...eventClients].map(async (client) => {
      try {
        await client.stream.write(chunk);
      } catch {
        eventClients.delete(client);
        client.close();
      }
    }));
  }

  function projectEventForHttp(event: StudioEvent): StudioEvent {
    const payload = event.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return event;
    const fields = payload as Record<string, unknown>;
    if ((event.source === 'resident-pet' || event.source === 'studio') && event.type.startsWith('dispatch.')
      && typeof fields.dispatchId === 'string') {
      const { dispatchId, resumesDispatchId, ...rest } = fields;
      return {
        ...event, payload: { ...rest, invocationId: dispatchId,
          ...(resumesDispatchId === undefined ? {} : { resumesInvocationId: resumesDispatchId }) },
      };
    }
    // Only Scheduler owns this receipt shape. Never rewrite arbitrary plugin payloads.
    const receipt = fields.receipt;
    if (event.source === 'scheduler' && event.type.startsWith('schedule.')
      && receipt && typeof receipt === 'object' && !Array.isArray(receipt)) {
      const { dispatchId, ...rest } = receipt as Record<string, unknown>;
      if (typeof dispatchId === 'string') {
        return { ...event, payload: { ...fields, receipt: { ...rest, invocationId: dispatchId } } };
      }
    }
    return event;
  }

  async function broadcastEvent(event: StudioEvent): Promise<void> {
    let data: string;
    try {
      data = JSON.stringify(projectEventForHttp(event));
    } catch (error) {
      console.error(
        '[studio-http] event serialization failed:',
        error instanceof Error ? error.message : error,
      );
      return;
    }
    await broadcastChunk(`event: studio.event\ndata: ${data}\n\n`);
  }

  function createApp(): Hono<StudioHttpEnvironment> {
    const app = new Hono<StudioHttpEnvironment>();

    app.use('*', async (requestContext, next) => {
      noStoreHeaders(requestContext);
      await next();
    });
    app.use('*', async (requestContext, next) => {
      const origin = readOrigin(requestContext.req.header('origin'));
      if (origin === null || (origin !== undefined && !allowedOrigins.has(origin))) {
        return requestContext.json({ error: 'Origin is not allowed.' }, 403);
      }
      await next();
    });
    app.use('*', cors({
      origin: (origin) => allowedOrigins.has(origin) ? origin : undefined,
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: ['Authorization', 'Content-Type'],
      maxAge: 600,
    }));
    app.use('*', async (requestContext, next) => {
      const route = routes.get(`${requestContext.req.method} ${requestContext.req.path}`);
      if (route?.authorization === 'route') {
        await next();
        return;
      }
      const principal = await authenticate(readBearerToken(requestContext.req.header('authorization')));
      if (!principal) {
        requestContext.header('WWW-Authenticate', 'Bearer');
        return requestContext.json({ error: 'Unauthorized.' }, 401);
      }
      // Built-in routes are the global Studio API; only client routes are open to other clients.
      if (principal.scope !== 'studio' && route?.authorization !== 'client'
        && !CLIENT_BUILTIN_ROUTES.has(`${requestContext.req.method} ${requestContext.req.path}`)) {
        return requestContext.json({ error: 'This client may not use this route.' }, 403);
      }
      requestContext.set('principal', principal);
      await next();
    });
    const limitJsonBody = (maxSize: number) => bodyLimit({
      maxSize,
      onError: (requestContext) => requestContext.json(
        { error: `Request body exceeds ${maxSize} bytes.` },
        413,
      ),
    });
    const limitGeneralBody = limitJsonBody(maxBodyBytes);
    const limitProfileBody = limitJsonBody(Math.min(maxBodyBytes, 96 * 1024));
    app.use('*', async (requestContext, next) => {
      // Hono's generic limiter buffers chunked bodies. The upload route owns a
      // separate streaming limit; every other route retains the existing cap.
      if (requestContext.req.method === 'POST' && requestContext.req.path === '/artifacts/upload') {
        await next();
        return;
      }
      const limit = requestContext.req.path === '/me/profile' ? limitProfileBody : limitGeneralBody;
      return limit(requestContext, next);
    });

    app.post('/artifacts/upload', async (requestContext) => {
      if (!options.artifactStore?.put) throw new HttpRequestError(503, 'Artifact upload storage is unavailable.');
      const request = requestContext.req.raw;
      const metadata = readArtifactUploadMetadata(request);
      const upload = prepareArtifactUpload(request, { maxBytes: maxUploadBytes, timeoutMs: uploadTimeoutMs });
      try {
        const artifact = await options.artifactStore.put({
          threadId: STUDIO_UPLOAD_THREAD_ID, ...metadata, body: upload.body,
        });
        return requestContext.json({ artifact }, 201);
      } finally { upload.dispose(); }
    });
    app.all('/artifacts/upload', (requestContext) => methodNotAllowed(requestContext, ['POST']));

    app.post('/dispatch', async (requestContext) => {
      const parsed = parseStudioDispatchRequest(await readJsonBody(requestContext));
      if (!parsed) throw new HttpRequestError(400, 'Invalid Studio dispatch request.');
      if (!context) throw new HttpRequestError(503, 'Studio HTTP Plugin is not running.');
      try {
        const receipt = await context.dispatch(parsed);
        return requestContext.json({
          petId: receipt.petId,
          invocationId: receipt.dispatchId,
          ...(receipt.metadata ? { metadata: receipt.metadata } : {}),
        }, 202);
      } catch (error) {
        throw new HttpRequestError(
          422,
          error instanceof Error ? error.message : String(error),
        );
      }
    });
    app.all('/dispatch', (requestContext) => methodNotAllowed(requestContext, ['POST']));

    // Bearer-authorized operator observation of the existing global dispatch domain.
    // Runtime entries contain identities only, never private request/model content.
    app.get('/dispatch/queues', (requestContext) => {
      if (!context?.listDispatchQueues) throw new HttpRequestError(503, 'Dispatch queue observation is unavailable.');
      return requestContext.json({ queues: context.listDispatchQueues() });
    });
    app.all('/dispatch/queues', (requestContext) => methodNotAllowed(requestContext, ['GET']));

    // Who this token is, so a client can tell what it may do (Console hides the rest).
    app.get('/me', async (requestContext) => {
      const principal = requestContext.get('principal')!;
      const client = await context?.clients?.get(principal.clientId);
      return requestContext.json({
        ...principal, displayName: client?.label ?? null, avatarDataUrl: client?.avatarDataUrl ?? null,
      });
    });
    app.post('/me/profile', async (requestContext) => {
      const principal = requestContext.get('principal')!;
      const body = await readJsonBody(requestContext) as { displayName?: unknown; avatarDataUrl?: unknown } | null;
      const client = await clientRequest(() => clients().setProfile(principal.clientId, {
        displayName: body?.displayName, avatarDataUrl: body?.avatarDataUrl,
      }));
      return requestContext.json({ ...principal, displayName: client.label, avatarDataUrl: client.avatarDataUrl ?? null });
    });
    app.all('/me', (requestContext) => methodNotAllowed(requestContext, ['GET']));
    app.all('/me/profile', (requestContext) => methodNotAllowed(requestContext, ['POST']));

    app.get('/agent-session/artifacts', async (requestContext) => {
      if (!options.artifactStore) throw new HttpRequestError(503, 'Artifact storage is unavailable.');
      const uri = requestContext.req.query('uri');
      try {
        if (!uri) throw new Error('Missing artifact URI');
        parseArtifactUri(uri);
      } catch { throw new HttpRequestError(400, 'Invalid artifact URI.'); }
      const artifact = await options.artifactStore.fetch(uri).catch((error: { code?: string; statusCode?: number }) => {
        if (error.code === 'ENOENT' || error.code === 'NoSuchKey' || error.statusCode === 404) {
          throw new HttpRequestError(404, 'Artifact not found.');
        }
        throw error;
      });
      if ('url' in artifact) return requestContext.redirect(artifact.url, 302);
      return new Response(artifact.body, { headers: {
        'Content-Type': artifact.ref.mimeType,
        'Content-Length': String(artifact.ref.size),
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(artifact.ref.name)}`,
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      } });
    });
    app.all('/agent-session/artifacts', (requestContext) => methodNotAllowed(requestContext, ['GET']));

    app.get('/pets', (requestContext) => {
      if (!context) throw new HttpRequestError(503, 'Studio HTTP Plugin is not running.');
      return requestContext.json({ pets: context.listPets() });
    });

    // Pet management.
    const pets = () => {
      if (!context?.pets) throw new HttpRequestError(503, 'Studio Pets are unavailable.');
      return context.pets;
    };
    const petRequest = async <T>(work: () => Promise<T>): Promise<T> => {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof StudioPetError)) throw error;
        throw new HttpRequestError({ invalid: 400, exists: 409, not_found: 404, locked: 503, busy: 409, confirmation_required: 409 }[error.code], error.message);
      }
    };
    app.post('/pets', async (requestContext) => {
      const body = await readJsonBody(requestContext) as { petId?: unknown; definitionId?: unknown; name?: unknown; channelId?: unknown; responsibility?: unknown } | null;
      return requestContext.json({
        pet: await petRequest(() => pets().create({
          petId: body?.petId, definitionId: body?.definitionId, name: body?.name, channelId: body?.channelId,
          ...(body?.responsibility !== undefined ? { responsibility: body.responsibility } : {}),
        })),
      }, 201);
    });
    app.get('/pets/records', async (requestContext) => requestContext.json({ pets: await petRequest(() => pets().list()) }));
    app.post('/pets/reopen', async (requestContext) => {
      const body = await readJsonBody(requestContext) as { petId?: unknown } | null;
      return requestContext.json({ pet: await petRequest(() => pets().reopenInstance(body?.petId)) });
    });
    app.post('/pets/remove', async (requestContext) => {
      const body = await readJsonBody(requestContext) as { petId?: unknown; confirmStop?: unknown } | null;
      const confirmStop = body?.confirmStop;
      if (confirmStop !== undefined && typeof confirmStop !== 'boolean') {
        throw new HttpRequestError(400, 'confirmStop must be a boolean.');
      }
      return requestContext.json({ pet: await petRequest(() => pets().removeInstance(body?.petId, { confirmStop })) });
    });
    app.post('/pets/close', async (requestContext) => {
      const body = await readJsonBody(requestContext) as { petId?: unknown; confirmStop?: unknown } | null;
      const confirmStop = body?.confirmStop;
      if (confirmStop !== undefined && typeof confirmStop !== 'boolean') {
        throw new HttpRequestError(400, 'confirmStop must be a boolean.');
      }
      return requestContext.json({ pet: await petRequest(() => pets().closeInstance(body?.petId, { confirmStop })) });
    });
    app.post('/pets/rename', async (requestContext) => {
      const body = await readJsonBody(requestContext) as { petId?: unknown; name?: unknown } | null;
      return requestContext.json({ pet: await petRequest(() => pets().rename(body?.petId, body?.name)) });
    });
    app.get('/pet-definitions', (requestContext) => requestContext.json({ definitions: pets().definitions() }));
    // Credential values are write-only: reads return names and times.
    app.get('/pet-credentials', async (requestContext) => {
      const credentials = pets().credentials;
      return requestContext.json({
        unlocked: credentials.unlocked(),
        credentials: await petRequest(() => credentials.list(requestContext.req.query('petId'))),
      });
    });
    app.post('/pet-credentials', async (requestContext) => {
      const body = await readJsonBody(requestContext) as { petId?: unknown; envName?: unknown; value?: unknown } | null;
      return requestContext.json({
        credential: await petRequest(() => pets().credentials.set({ petId: body?.petId, envName: body?.envName, value: body?.value })),
      });
    });
    app.post('/pet-credentials/remove', async (requestContext) => {
      const body = await readJsonBody(requestContext) as { petId?: unknown; envName?: unknown } | null;
      return requestContext.json(await petRequest(() => pets().credentials.remove({ petId: body?.petId, envName: body?.envName })));
    });
    app.all('/pets', (requestContext) => methodNotAllowed(requestContext, ['GET', 'POST']));
    app.all('/pets/records', (requestContext) => methodNotAllowed(requestContext, ['GET']));
    app.all('/pets/reopen', (requestContext) => methodNotAllowed(requestContext, ['POST']));
    app.all('/pets/remove', (requestContext) => methodNotAllowed(requestContext, ['POST']));
    app.all('/pets/close', (requestContext) => methodNotAllowed(requestContext, ['POST']));
    app.all('/pets/rename', (requestContext) => methodNotAllowed(requestContext, ['POST']));
    app.all('/pet-definitions', (requestContext) => methodNotAllowed(requestContext, ['GET']));
    app.all('/pet-credentials', (requestContext) => methodNotAllowed(requestContext, ['GET', 'POST']));
    app.all('/pet-credentials/remove', (requestContext) => methodNotAllowed(requestContext, ['POST']));

    app.get('/events', (requestContext) => {
      if (eventClients.size >= maxEventClients) {
        return requestContext.json({ error: 'Too many event clients.' }, 503);
      }
      const response = streamSSE(requestContext, async (stream) => {
        let resolveClosed: (() => void) | undefined;
        const closed = new Promise<void>((resolve) => {
          resolveClosed = resolve;
        });
        const close = () => resolveClosed?.();
        const client: EventClient = { stream, close };
        const abort = () => close();
        eventClients.add(client);
        requestContext.req.raw.signal.addEventListener('abort', abort, { once: true });
        try {
          await stream.write('retry: 3000\n: connected\n\n');
          await closed;
        } finally {
          requestContext.req.raw.signal.removeEventListener('abort', abort);
          eventClients.delete(client);
        }
      });
      response.headers.set('Cache-Control', 'no-cache, no-transform');
      response.headers.set('X-Accel-Buffering', 'no');
      return response;
    });
    app.all('/events', (requestContext) => methodNotAllowed(requestContext, ['GET']));

    // Exact-session observation: the Host's snapshot and that session's own
    // messages. Reading never selects, creates or resumes a session.
    app.get('/pet-sessions/snapshot', async (requestContext) => {
      const petSessions = context?.petSessions;
      if (!petSessions) throw new HttpRequestError(503, 'Session observation is unavailable.');
      const { petId, sessionId } = readSessionTarget(requestContext);
      const options = readSessionReadOptions(requestContext);
      try {
        return requestContext.json({ petId, snapshot: await petSessions.snapshot(petId, sessionId, options) });
      } catch (error) {
        throw readSessionAccessError(error);
      }
    });
    app.all('/pet-sessions/snapshot', (requestContext) => methodNotAllowed(requestContext, ['GET']));

    app.get('/pet-sessions/history', async (requestContext) => {
      const petSessions = context?.petSessions;
      if (!petSessions?.history) throw new HttpRequestError(404, 'Not found.');
      const { petId, sessionId } = readSessionTarget(requestContext);
      const before = requestContext.req.query('before');
      const raw = requestContext.req.query('limit') ?? '100';
      const limit = /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
      if (!before?.trim() || !Number.isInteger(limit) || limit > 500) {
        throw new HttpRequestError(400, 'A before cursor and a page limit from 1 to 500 are required.');
      }
      try {
        const page = await petSessions.history(petId, sessionId, { before, limit });
        return requestContext.json({ petId, sessionId, before, ...page });
      } catch (error) {
        throw readSessionAccessError(error);
      }
    });
    app.all('/pet-sessions/history', (requestContext) => methodNotAllowed(requestContext, ['GET']));

    app.get('/pet-sessions/events', async (requestContext) => {
      const petSessions = context?.petSessions;
      if (!petSessions) throw new HttpRequestError(503, 'Session observation is unavailable.');
      const { petId, sessionId } = readSessionTarget(requestContext);
      const options = readSessionReadOptions(requestContext);
      if (eventClients.size + sessionObservers >= maxEventClients) {
        return requestContext.json({ error: 'Too many event clients.' }, 503);
      }
      // Attach before answering, so an unknown session is a 404 rather than
      // an empty stream; the first message is always the session snapshot.
      const pending: string[] = [];
      let write: ((chunk: string) => void) | null = null;
      let detach: () => void;
      try {
        detach = await petSessions.observe(petId, sessionId, (message) => {
          const chunk = `event: agent.session\ndata: ${JSON.stringify(message)}\n\n`;
          if (write) write(chunk);
          else pending.push(chunk);
        }, options);
      } catch (error) {
        throw readSessionAccessError(error);
      }
      sessionObservers += 1;
      const response = streamSSE(requestContext, async (stream) => {
        let resolveClosed: (() => void) | undefined;
        const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
        const close = () => resolveClosed?.();
        let writing = Promise.resolve();
        const enqueue = (chunk: string) => {
          writing = writing.then(() => stream.write(chunk)).then(() => undefined, close);
        };
        const heartbeatTimer = setInterval(() => enqueue(': heartbeat\n\n'), heartbeatIntervalMs);
        heartbeatTimer.unref();
        const client: EventClient = { stream, close };
        sessionStreams.add(client);
        requestContext.req.raw.signal.addEventListener('abort', close, { once: true });
        try {
          enqueue('retry: 3000\n: connected\n\n');
          for (const chunk of pending.splice(0)) enqueue(chunk);
          write = enqueue;
          await closed;
        } finally {
          clearInterval(heartbeatTimer);
          requestContext.req.raw.signal.removeEventListener('abort', close);
          sessionStreams.delete(client);
          detach();
          sessionObservers -= 1;
        }
      });
      response.headers.set('Cache-Control', 'no-cache, no-transform');
      response.headers.set('X-Accel-Buffering', 'no');
      return response;
    });
    app.all('/pet-sessions/events', (requestContext) => methodNotAllowed(requestContext, ['GET']));

    // The one write: answer the session's current review. 202 means the Host
    // took the answer, not that it applied; the outcome arrives on the
    // session's events under the same requestId.
    app.post('/pet-sessions/review', async (requestContext) => {
      const dispatchReview = context?.dispatchReview;
      if (!dispatchReview) throw new HttpRequestError(503, 'Session review is unavailable.');
      const parsed = parseSessionReviewBody(await readJsonBody(requestContext));
      if (!parsed) throw new HttpRequestError(400, 'Expected a review answer for one Pet session.');
      try {
        await dispatchReview(parsed.petId, parsed.sessionId, parsed.request);
      } catch (error) {
        throw readSessionAccessError(error);
      }
      return requestContext.json({ requestId: parsed.request.requestId }, 202);
    });
    app.all('/pet-sessions/review', (requestContext) => methodNotAllowed(requestContext, ['POST']));

    // Client management. Keys are returned only when created.
    const clients = () => {
      if (!context?.clients) throw new HttpRequestError(503, 'Studio clients are unavailable.');
      return context.clients;
    };
    const clientRequest = async <T>(work: () => Promise<T>): Promise<T> => {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof StudioClientError)) throw error;
        throw new HttpRequestError({ invalid: 400, exists: 409, not_found: 404, locked: 503 }[error.code], error.message);
      }
    };
    const readClientId = (body: unknown): unknown => (body as { clientId?: unknown } | null)?.clientId;
    app.get('/clients', async (requestContext) => requestContext.json({
      clients: (await clients().list()).map(({ avatarDataUrl: _avatarDataUrl, ...client }) => client),
      localClientId,
    }));
    app.post('/clients', async (requestContext) => {
      const body = await readJsonBody(requestContext) as { clientId?: unknown; label?: unknown } | null;
      return requestContext.json(await clientRequest(() => clients().create({ clientId: body?.clientId, label: body?.label })), 201);
    });
    app.post('/clients/revoke', async (requestContext) => {
      const clientId = readClientId(await readJsonBody(requestContext));
      if (clientId === localClientId) throw new HttpRequestError(400, 'The local client cannot be revoked.');
      const { avatarDataUrl: _avatarDataUrl, ...client } = await clientRequest(() => clients().revoke(clientId));
      return requestContext.json({ client });
    });
    app.post('/clients/keys', async (requestContext) => {
      const clientId = readClientId(await readJsonBody(requestContext));
      if (clientId === localClientId) throw new HttpRequestError(400, 'The local client uses the Host token, not keys.');
      return requestContext.json(await clientRequest(() => clients().addKey(clientId)), 201);
    });
    app.all('/clients', (requestContext) => methodNotAllowed(requestContext, ['GET', 'POST']));
    app.all('/clients/revoke', (requestContext) => methodNotAllowed(requestContext, ['POST']));
    app.all('/clients/keys', (requestContext) => methodNotAllowed(requestContext, ['POST']));

    app.all('*', async (requestContext) => {
      const route = routes.get(`${requestContext.req.method} ${requestContext.req.path}`);
      if (route) {
        let text: Promise<string> | undefined;
        let body: Promise<unknown> | undefined;
        const result = await route.handle({
          url: new URL(requestContext.req.url),
          headers: requestContext.env.incoming.headers,
          readText: () => {
            text ??= requestContext.req.text();
            return text;
          },
          readJson: () => {
            validateJsonContentType(requestContext);
            body ??= (text ??= requestContext.req.text()).then(parseJsonText);
            return body;
          },
          ...(route.authorization === 'route' ? {} : { principal: requestContext.get('principal') }),
        });
        const status = readRouteStatus(result.status);
        if (result.kind === 'json') return jsonResponse(requestContext, status, result.body);
        if (result.kind === 'text') {
          return textResponse(
            requestContext,
            status,
            result.body,
            result.contentType ?? 'text/plain; charset=utf-8',
          );
        }
        throw new Error('Studio HTTP route returned an invalid result.');
      }

      const allowedMethods = [...routes.values()]
        .filter(({ path }) => path === requestContext.req.path)
        .map(({ method }) => method);
      if (allowedMethods.length > 0) return methodNotAllowed(requestContext, [...new Set(allowedMethods)]);
      return requestContext.json({ error: 'Not found.' }, 404);
    });

    app.onError((error, requestContext) => {
      const requestError = error instanceof HttpRequestError
        ? error
        : new HttpRequestError(500, 'Internal server error.');
      return jsonResponse(requestContext, requestError.status, { error: requestError.message });
    });
    return app;
  }

  return {
    name,
    toolkits: [],
    address: () => currentAddress ? { ...currentAddress } : null,
    start: async (pluginContext) => {
      if (started || stopped) throw new Error('Studio HTTP Plugin can only be started once.');
      started = true;
      // The local Host token is an ordinary client, so it can be a Channel member like any other.
      await pluginContext.clients?.ensure({ clientId: localClientId, label: null });
      context = pluginContext;
      const app = createApp();
      const nextServer = createServer(getRequestListener(app.fetch));
      nextServer.requestTimeout = 15_000;
      nextServer.headersTimeout = 10_000;
      nextServer.keepAliveTimeout = 5_000;
      server = nextServer;
      try {
        unexposeRoutes = pluginContext.hooks.expose(
          STUDIO_HTTP_ROUTES_HOOK_NAME,
          routesHook,
        );
        currentAddress = await listen(nextServer, options.port);
        unsubscribeEvents = pluginContext.subscribe(broadcastEvent);
        heartbeat = setInterval(() => {
          void broadcastChunk(': heartbeat\n\n');
        }, heartbeatIntervalMs);
        heartbeat.unref();
      } catch (error) {
        unexposeRoutes?.();
        unexposeRoutes = undefined;
        context = undefined;
        currentAddress = null;
        await closeServer(nextServer).catch(() => undefined);
        server = undefined;
        throw error;
      }
    },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      unexposeRoutes?.();
      unexposeRoutes = undefined;
      routes.clear();
      unsubscribeEvents?.();
      unsubscribeEvents = undefined;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = undefined;
      for (const client of eventClients) client.close();
      eventClients.clear();
      for (const client of sessionStreams) client.close();
      sessionStreams.clear();
      const activeServer = server;
      server = undefined;
      currentAddress = null;
      context = undefined;
      if (activeServer) await closeServer(activeServer);
    },
  };
}

function readInstalledHttpOptions(
  value: Record<string, unknown> | undefined,
): Omit<CreateStudioHttpPluginOptions, 'authToken'> {
  const options = value ?? {};
  const allowed = new Set([
    'port',
    'allowedOrigins',
    'name',
    'maxBodyBytes',
    'maxUploadBytes',
    'uploadTimeoutMs',
    'maxEventClients',
    'heartbeatIntervalMs',
    'jwt',
  ]);
  const unknown = Object.keys(options).find((key) => !allowed.has(key));
  if (unknown) throw new Error(`Studio HTTP Plugin option "${unknown}" is not supported.`);
  const numbers = ['port', 'maxBodyBytes', 'maxUploadBytes', 'uploadTimeoutMs', 'maxEventClients', 'heartbeatIntervalMs'] as const;
  for (const field of numbers) {
    if (options[field] !== undefined && typeof options[field] !== 'number') {
      throw new Error(`Studio HTTP Plugin option "${field}" must be a number.`);
    }
  }
  if (options.name !== undefined && typeof options.name !== 'string') {
    throw new Error('Studio HTTP Plugin option "name" must be a string.');
  }
  if (
    options.allowedOrigins !== undefined
    && (!Array.isArray(options.allowedOrigins)
      || options.allowedOrigins.some((origin) => typeof origin !== 'string'))
  ) {
    throw new Error('Studio HTTP Plugin option "allowedOrigins" must be a string array.');
  }
  const jwt = options.jwt === undefined ? undefined : readInstalledJwt(options.jwt);
  return {
    port: (options.port as number | undefined) ?? 3211,
    ...(jwt ? { jwt } : {}),
    ...(options.allowedOrigins
      ? { allowedOrigins: options.allowedOrigins as string[] }
      : {}),
    ...(typeof options.name === 'string' ? { name: options.name } : {}),
    ...(typeof options.maxBodyBytes === 'number' ? { maxBodyBytes: options.maxBodyBytes } : {}),
    ...(typeof options.maxUploadBytes === 'number' ? { maxUploadBytes: options.maxUploadBytes } : {}),
    ...(typeof options.uploadTimeoutMs === 'number' ? { uploadTimeoutMs: options.uploadTimeoutMs } : {}),
    ...(typeof options.maxEventClients === 'number'
      ? { maxEventClients: options.maxEventClients }
      : {}),
    ...(typeof options.heartbeatIntervalMs === 'number'
      ? { heartbeatIntervalMs: options.heartbeatIntervalMs }
      : {}),
  };
}

function readInstalledJwt(value: unknown): StudioHttpJwtOptions {
  const issuerKeys = new Set(['issuer', 'audience', 'jwksUrl', 'publicKey', 'clientPrefix', 'algorithms']);
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => key !== 'issuers')
    || !Array.isArray((value as { issuers?: unknown }).issuers)) {
    throw new Error('Studio HTTP Plugin option "jwt" must be an object with an "issuers" array.');
  }
  const issuers = (value as { issuers: unknown[] }).issuers.map((input, index) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error(`Studio HTTP Plugin jwt.issuers[${index.toString()}] must be an object.`);
    }
    const issuer = input as Record<string, unknown>;
    const unknown = Object.keys(issuer).find((key) => !issuerKeys.has(key));
    if (unknown) throw new Error(`Studio HTTP Plugin jwt.issuers[${index.toString()}] option "${unknown}" is not supported.`);
    if (issuer.algorithms !== undefined
      && (!Array.isArray(issuer.algorithms) || issuer.algorithms.some((algorithm) => typeof algorithm !== 'string'))) {
      throw new Error(`Studio HTTP Plugin jwt.issuers[${index.toString()}].algorithms must be a string array.`);
    }
    return issuer as StudioHttpJwtIssuer;
  });
  return { issuers };
}

/** Installed-package entry used by the standalone Studio Plugin resolver. */
export function createStudioPlugin(
  options: Record<string, unknown> | undefined,
  environment: InstalledStudioHttpPluginEnvironment,
): StudioHttpPlugin {
  const authToken = readWireAuthToken();
  if (!authToken) {
    throw new Error('Studio HTTP Plugin requires the Host local auth token.');
  }
  return createStudioHttpPlugin({
    ...readInstalledHttpOptions(options),
    authToken,
    artifactStore: createHostArtifactStore(buildHostRuntimeConfig(environment.workdir)),
  });
}
