# Studio API

> Status: current contract. The public API is exported by
> [`@pinpawo/studio-core`](../../../packages/studio/src/index.ts).

Studio controls each live Pet through its Dispatch port. Plugins can also
observe exact Sessions through a read-only port. The Host owns native Session
execution and checkpoints.

```ts
type StudioPetRegistration = {
  petId: string;
  definitionId: string;
  channelId: string;
  name: string;
  createdAt: string;
};

type StudioPetRuntime = {
  dispatch: PetDispatchPort;
  sessions?: Pick<PetSessionPort, 'history' | 'snapshot' | 'observe'>;
  close: () => Promise<void>;
};

type StudioDispatchRequest = {
  petId: string;
  request: string;
  session?: { id: string; create?: boolean }; // in-process Plugin only
  scope?: { namespace: string; id: string }; // in-process Plugin only
  metadata?: JsonObject;
  idempotencyKey?: string;
};

type StudioDispatchInput = StudioDispatchRequest | StudioReviewDispatch;
```

Ordinary `POST /dispatch` accepts `{ petId, request, metadata?, idempotencyKey? }`
and returns `202 { petId, invocationId, metadata? }`. Request text always
means new work. Only in-process Plugins may set `session` and `scope`.
See [review dispatch](#exact-pet-session-observation-and-review) for the other wire form.

`Studio.dispatch()` validates the live Pet, allocates an `invocationId`, and
returns an admission receipt after the resident dispatch port accepts the input.
The receipt has no completion, execution status, output, error, or cancellation
handle. Queueing and the dispatch gate belong to the resident runtime; execution
is observed through Agent Session events, checkpoints, or Plugin-owned domain
state rather than a Studio result.

After ordinary admission, Studio publishes a live `dispatch.accepted` event with the
`invocationId`, target `petId`, request text, and producer name. This is an
observability fact on the same non-durable event bus, not a completion signal or
a dispatch result store. Idempotent replay returns the original receipt without
publishing another accepted event. Simultaneous submissions share the pending
admission Promise. Keys are scoped to producer and Pet; a failed admission releases
the process-local reservation. This is not a durable replay or exactly-once guarantee.

Plugins may declare `contextNamespaces` and register a context provider during startup. The composing Host receives a generic context resolver. For a scoped invocation, the Host asks its owner to resolve system sections from the trusted scope, Pet and session, then snapshots them for the run. Prompt content is not a dispatch parameter. The built-in Studio Host connects this resolver when constructing each resident Pet; embedded applications that assemble their own Pet runtimes must connect it explicitly. Providers are not HTTP inputs, and ordinary unscoped conversations do not acquire a Plugin scope. A declared provider that is unavailable causes scoped admission to fail. Context sections may be sent with each model call, so registration does not itself reduce token use.

Plugins receive `dispatch`, `notify`, `subscribe`, `listPets`, `listDispatchQueues`, Plugin
hook installation, and `storage`: `storage.open(migrations)` applies the Plugin's pending
migrations in the shared Studio database (SQLite or Postgres, set by `studio.json` `storage`)
and returns a Kysely instance. Each Plugin owns its tables and its `<name>_migrations` history;
Studio closes the database after every Plugin has stopped. `allocateSessionId(petId)` names a new
session for `dispatch({ session: { id, create: true } })` without creating it.
Capability definitions and selection belong to the Host. Studio's Pet configuration
may explicitly reference shared definitions with `sharedCapabilities`; the existing
Host catalog assembles these with the Pet's private directory. Plugins do not
register or automatically add Capabilities. See [configuration](../../studio/configuration.md#per-pet-capability-directory).

A Plugin may define Toolkits; their tools call `readStudioInvocation()` from `@pinpawo/studio-core` to learn which admitted
dispatch (Pet, invocation, session, scope) they run in, and get `undefined` outside one. A Plugin
cannot construct a Pet, inspect a runtime, or participate in Agent Session conversation, and needs
no import from `pinpawo/host-runtime`.

Every published `StudioEvent` carries an `eventId` that Studio assigns at `notify()`, along with
`source` and `occurredAt`; subscribers can use it to tell two events apart even when they share a
millisecond. Producers can attach an opaque `topic`;
`subscribe(handler, { source, topic })` registers an exact subscription, so
unrelated topics never enter that subscriber's pending work. Without a selector,
subscription observes all events. Topics are routing labels, not authorization.
The process-local event bus serializes handler work per subscriber,
while different subscribers proceed independently. A slow online subscriber may
therefore have pending events in memory. Unsubscribing drops its pending work that
has not started; the bus does not persist or replay missed events.

## Global dispatch observation

The Studio HTTP Plugin exposes `GET /dispatch/queues` under the existing Studio
Bearer authority. It forwards each resident Pet's actual global admission snapshot:
state, active operation, queue counts, and optional active / queued dispatch identities.
Queue entries include dispatch ID, enqueue time, and admitted session / scope
correlation, with no request text or model content. Conversation holds are counts,
not a second dispatch queue. This read-only endpoint neither schedules nor restores work.
The local operator's existing Bearer authority can observe all configured Pets;
the JSON includes other Channels' scope IDs and session / dispatch correlation IDs.
The Channel activity panel shows current Pet state and the selected source,
without pending counts, input lists, session IDs or request bodies. The model
does not consume this endpoint. Disconnected or failed reads mark current
activity unknown. A waiting gate alone does not establish a human review.

## Exact Pet session observation and review

The HTTP Plugin uses `context.petSessions` for reads and `context.dispatch` for
answers. Both require Studio scope on the existing credential and an allowed
Origin when present. An unknown Pet or Session returns `404`. No operation
creates a Session or falls back to the active one.

| Route | Result |
| --- | --- |
| `GET /pet-sessions/snapshot?petId&sessionId` | `{ petId, snapshot }`, the Host's `AgentSessionSnapshot` |
| `GET /pet-sessions/history?petId&sessionId&before&limit` | Earlier timeline entries and the remaining omitted count |
| `GET /pet-sessions/events?petId&sessionId` | SSE `agent.session`: first `session.snapshot.result`, then only that session's `AgentServerMessage`s |
| `POST /dispatch` | `StudioReviewDispatch` → `202 { requestId }` |

Submit a fresh `requestId` and the exact pending interrupt and choices from
the Session. The review body has this shape.

```json
{
  "kind": "review",
  "petId": "executor",
  "sessionId": "executor:0000000b",
  "requestId": "answer-1",
  "interruptId": "interrupt-1",
  "value": { "decisions": [{ "interactionId": "operation-1", "selectedOptionId": "allow" }] }
}
```

Decisions may include the option's `input` object. A malformed body, extra
targeting fields, an idempotency key or a raw Host command returns `400`.
The Host validates the current interrupt and decisions under the Pet gate.
Studio requires a matching Dispatch continuation on that exact Pet and Session.
An unrelated Chat/TUI pause, missing or stale continuation, mismatched
decision, duplicate answer or busy Pet returns `409` without resuming.

Each admitted answer resumes the same native run in a new Dispatch linked
to the segment that paused. Its `dispatch.accepted` event carries `kind`,
`invocationId`, `petId`, `sessionId`, `requestId` and `producer`, without decisions.
The original Channel receives the public reply once. A direct Dispatch stays
Session-only, even in a Session bound to a Channel.

While Studio is running, the owning Pet Head posts a short reply to the original
Channel message when that dispatch pauses for human review. The reply is stored
once per interrupt, does not trigger other Heads, and carries no review options
or tool arguments. The Pet Session view still owns the current review and its
actions; a historical reminder is not proof that a review is still pending.

Observing holds no interactive connection and never changes the active session.
The `202` receipt confirms admission only. Follow `run.started` and subsequent
events or errors by `requestId`. If the result is uncertain, reread the Session.
Never automatically resend an answer or try another endpoint. Snapshots re-read the
checkpoint when a run started or settled during the read, so a reconnect
straddling a run's end shows its final state. Transient tool `raw` payloads are live
only; a reconnect rebuilds from the checkpoint snapshot.

Release the Agent Studio service, CLI, Console and native Studio App together.
There is no compatibility endpoint or migration for older suspended approvals.

## Channel messages and addressing

Channel contributes these routes to the HTTP Plugin with `client` authorization:
any Studio client key, or the local Host token, may call them. The caller is the
member `human:<clientId>` (the local token is `human:local`). A request on a
Channel the actor is not a current member of is `403` except for the Studio-authority
management routes noted below; an unknown Channel is `404`.
A human joins only as an active Studio client, and its label is the client's label.

| Route | Input / result |
|---|---|
| `GET /channels` | Paginated Channels the actor is a member of, plus `viewerParticipantId`. With `all=true`, the local Host token lists every Channel. |
| `POST /channels` | `title`, optional `description`, `prompt` and `workdir`; `pets` may be omitted or `[]`, and non-empty arrays are rejected. Only Studio authority may supply a non-empty prompt or a workdir. The human creator is the only initial member; no Pet instances are created. `201 { channel, members }`. |
| `POST /channels/update` | `channelId`, optional `title`, optional `description` and `prompt` (`null` clears the corresponding field). Members may edit title and description; only Studio authority may modify or clear prompt, even when the caller created the Channel. Non-member Studio authority may update prompt alone; mixed updates still require membership. |
| `GET /channels/context?channelId=...` | Channel, current members, a page of messages (the newest by default; `before` reads older, `after` newer), `viewerParticipantId`. |
| `GET /channels/members?channelId=...` | Current members. The local Host token may read any Channel's members. |
| `POST /channels/members` | `channelId`, `kind` (`human` \| `pet`), `id`; adds or rejoins an active human client. An already-live Pet in its owner Channel returns its projected membership. Pet creation or reopen uses the lifecycle API; instances cannot join another Channel. Human admission requires the creator or the local Host token for recovery; a pending applicant must be decided through the request endpoint. |
| `POST /channels/members/remove` | `channelId`, `kind`, `id`, optional `confirmStop`; a human leaves, or a Pet instance is permanently removed. Resident Pet removal requires `confirmStop: true` and awaits business stop before final removal. Identity and history remain. `409` for the last human member. Any member, or the local Host token for any Channel. |
| `GET /channels/sessions?channelId=...` | Each Pet's session in this Channel, for `/pet-sessions/*`. |
| `GET /channels/join-requests` | Lists your own applications. With `channelId`, lists pending requests only for that Channel’s active creator. |
| `POST /channels/join-requests` | `channelId` (the creator-shared UUID); submits or returns the current pending application. A named account is required. |
| `POST /channels/join-requests/withdraw` | `channelId`, `requestId`; withdraws your own pending application. |
| `POST /channels/join-requests/decide` | `channelId`, `requestId`, `decision` (`approve` or `reject`); creator only. Approval inserts membership atomically. Mutations return `{ requestId, channelId, clientId, displayName, status }`. |
| `POST /channels/messages` | `channelId`, `body`, optional `replyTo`, `mentions`; saved message. |

`workdir` is an optional Host-side execution directory for every Pet owned by
the Channel. It can be supplied only at Channel creation and is persisted with
the Channel; there is no Pet override. The Host resolves a relative path against
the Studio workdir and validates it when assembling a Pet. Omission uses the
Studio workdir. An invalid or inaccessible directory fails assembly rather than
falling back; the error identifies the Channel and directory. This directory is
a path resolution base, not a filesystem sandbox. It does not move Studio
configuration, storage, checkpoints or session records, or alter independently
configured Plugin roots and authorization.

The former `artifacts` message input and response field have been removed. The
strict message schema rejects that input with `400`; clients must omit it.
Existing database message JSON is not rewritten or deleted: an old `artifacts`
value can remain in the stored row, but is no longer projected by the message API
or displayed by Console. Authors, body text, reply links and mentions remain
readable. This API uses only the current message shape; no attachment migration
or compatibility alias is added.

`prompt` is an optional Channel collaboration instruction, separate from its
human-facing description. It is trimmed, limited to 50,000 characters, and an
empty value clears it. Current members can read it; only Studio authority can set
a non-empty prompt on creation or modify or clear it later. Ordinary clients can
create Channels without a prompt, but cannot edit one even as the creator. A
Channel-scoped Pet run receives the Plugin's shared instructions and Channel metadata
even without an announcement. The optional `channel_context` Capability is selected
explicitly through Pet configuration and executed by the Agent as an ordinary subtask. The Host uses a
snapshot of the system sections for that run; edits apply to later dispatches, not to the current run or its approval
continuation. The prompt expresses collaboration intent, not authorization; it
does not override Host or PET safety rules, grant tool access, change review policy,
or change Channel membership. Supplying it does not guarantee model compliance. See the
[design draft](../../design/studio/channel-collaboration-prompt.md).

Pagination uses `after` / `limit` and returns `nextAfter` / `hasMore`. Channel
messages are read from the newest page by default; `before=nextBefore` reads the
page before it while `hasEarlier`, and `after=nextAfter` reads what came later.
Messages are in sequence order either way, and `after` and `before` cannot be
combined. Schemas and
limits are defined by [ChannelService](../../../plugins/channel/src/channelService.ts).
`mentions: [{participantId}]` and direct Markdown `[@label](participant:pet:reviewer)`
share one parser and address only current members; request-body author, source and
scope claims are rejected. A Pet's public final reply in its Channel session is
saved as a message with its verified author and an external reference for
deduplication. A newly committed message publishes a live
`channel.message.created` event through `ChannelService.subscribe`, without
awaiting asynchronous listeners; the Channel Plugin also forwards it to the
Studio event bus described above. Missed events are not replayed, though history
remains queryable. Each online Pet Instance has a Head that independently decides
whether to reply, submit input or request an exact stop. A mention does
not guarantee a response. Explicit Host dispatch and scheduler/trigger entry
points remain independent. See the [Channel model](../../design/studio/channel-model.md)
and [addressing design](../../design/studio/channel-addressing-and-execution.md).

## Pet instances

A reusable definition describes how a Pet works. Each concrete instance has its
own `petId`, runtime and sessions, and exactly one immutable owner `channelId`.
Studio operators can request an editable preview before saving anything.
`POST /creation-proposals` takes only `{ mode, goal }`. Use `newChannel` or
`addPets` and a goal of 1–2000 UTF-16 units. Studio sends the goal, mode
and current template IDs, names and override flags to its default model.
The response contains `title` (null for additions) and 1–4 `pets` with
`definitionId`, `name` and an instance `responsibility` for customizable
templates. No directory, existing members or messages are read. A failed
draft can be replaced manually. No request to this route creates a Channel,
Pet, definition, session or work item.

After confirmation, create an empty Channel or use an existing owner.
The following routes require Studio scope.

| Route | Input / result |
|---|---|
| `GET /pet-definitions` | `{ definitions: [{ definitionId, name, supportsResponsibilityOverride? }] }`. |
| `POST /pets` | Required `petId`, `definitionId`, `name`, `channelId`; the definition and owner Channel must exist. Optional trimmed `responsibility` (up to 500 UTF-16 units) requires an opted-in template and leaves permissions unchanged. `201 { pet }`. |
| `GET /pets/records` | `{ pets: [...] }`, all retained instance records, including `closedAt` or `removedAt` when set. Local authority only. |
| `POST /pets/close` | `{ petId, confirmStop? }`; temporarily closes after confirmed business stop, returning `{ pet }` with `closedAt`. |
| `POST /pets/reopen` | `{ petId }`; restores a temporarily closed instance with the same id, owner, sessions and credentials. Removed instances cannot reopen. |
| `POST /pets/remove` | `{ petId, confirmStop? }`; permanently removes after confirmed business stop, returning `{ pet }` with `removedAt`. History remains. |

For example, after creating a Channel, send this body to `POST /pets`:

```json
{
  "petId": "executor-release",
  "definitionId": "executor",
  "name": "Executor",
  "channelId": "CHANNEL_ID"
}
```

Live instance records supply Channel Pet membership; there is no separate Pet
join. Close is temporary; Remove, including Channel Pet member removal, is
permanent. Both retain id, owner, credentials, sessions and messages. Only Remove
prevents reopening forever; a replacement then requires a new `petId`.
Ordinary client keys cannot read definitions, create instances or call these
local-authority management routes. Channel members may manage humans and remove
a Pet member under the existing Channel permissions.

For a resident instance, both Close and Remove require `confirmStop: true`.
This confirms stopping current work and cancelling inputs that have not started.
The backend waits for business work to stop, then persists the distinct final
state in the same operation; a second removal request is not needed. Without
confirmation the action is refused. Stop failure or an uncertain outcome is not
final-action success: retain the instance and history, inspect state before
retrying. Neither action answers or resumes a pending review. A closed instance
can be removed without another resident stop.

The CLI supports `pets definitions`, `pets records` and creation with
`pets create <petId> --definition <definitionId> --name <name> --channel <channelId>`.
After explicit stop consent, use:

```sh
pinpawo-studio pets close executor-release --confirm-stop
pinpawo-studio pets records
pinpawo-studio pets reopen executor-release
pinpawo-studio pets remove executor-release --confirm-stop
```

Channel removal uses `channels remove-member <channelId> --member pet:<petId>
--confirm-stop`. `GET /pets` remains live-only. Local-authority record metadata
enables retained identity display, but does not add closed-session inspection;
client history names may still fall back to ids.
See the [ownership upgrade limit](../../studio/configuration.md#pet-instance-setup)
before opening an existing database with this version.

## Studio clients

Every HTTP request is authenticated as a Studio client. The local Host token is
the client `local` and may use every route; other clients authenticate with a
key and may use only routes registered with `client` authorization (the Channel
routes) plus `GET /me`, `POST /me/profile` and `GET /pets`. Keys are `pps_…`, shown once, stored as
SHA-256 hashes.

| Route | Input / result |
|---|---|
| `GET /me` | `{ clientId, scope, displayName }` for the token. `displayName` is null for a new identity still missing a name. |
| `POST /me/profile` | `{ displayName }` (1–160 characters after trimming); updates only the caller, returning the same shape as `GET /me`. |
| `GET /pets` | `{ pets: [{ petId, definitionId, channelId, name, createdAt }] }`, the live Pet instance directory. It does not list closed instances or attach Pets to Channels. |

`/events`, `/dispatch`, `/dispatch/queues` and `/pet-sessions/*` stay with the
local Host token, so a client follows its Channels by polling the Channel
routes. The Console does this when it connects with a client key or JWT: it
shows only the Channel page, without dispatch queues or Pet sessions.

`GET /events` carries live `studio.event` frames from the Studio bus and
separate `studio.presentation` frames for display refreshes. A presentation
frame with `source: "channel"` and `type: "channel.message.summary"` includes
`eventId`, `occurredAt` and a payload containing only `channelId` and
`messageId`. Recheck the existing message through the authorized Channel
context route. Its sequence, body and attachments stay unchanged. Presentation
frames have no replay and never reach Plugin event subscribers.

These routes take the local Host token:

| Route | Input / result |
|---|---|
| `GET /clients` | `{ clients, localClientId }`. |
| `POST /clients` | `clientId` (1–64 of letters, digits, `.`, `_`, `-`), `label`; `201 { client, key }`. `409` if the id exists. |
| `POST /clients/keys` | `clientId`; another key for an active client, `201 { clientId, key }`. |
| `POST /clients/revoke` | `clientId`; all its keys stop working. The local client cannot be revoked. |

The CLI equivalents are `pinpawo-studio clients list|add|add-key|revoke`.

With the `jwt` option, a JWT from a configured issuer is also accepted as the
Bearer token. A valid token (signature, `iss`, `aud`, `nbf`, required `exp` and
`sub`) is the client `<clientPrefix>.<sub>` with `client` scope, registered on
first use with the `name` claim as the display name, or marked as needing a name when the claim is absent. Revoking that client
with `POST /clients/revoke` refuses its later tokens. See the
[HTTP Plugin design](../../design/studio/http-plugin.md#外部-jwt) for the options.

## Host lifecycle

`StudioHost` loads configured definitions and restores the still-open Pet
instances stored in the Studio database. Any Pet startup failure rolls the whole
Host back. Normal process shutdown is separate from explicit Close or Remove:
a later startup restores only instances with neither `closedAt` nor `removedAt`.
Closed instances require Reopen; removed instances cannot return.
`startStudioHost()` also starts the host Pet-scoped Agent Session listener. Configured HTTP Plugins provide the Studio control plane;
Studio has no built-in WebSocket or stdio dispatch protocol.

## Host Agent Session HTTP

The host listener also exposes HTTP/SSE alongside its WebSocket, on the
Pet port (default `3212`). This is separate from the Studio HTTP Plugin (`3211`).
All routes require the existing Bearer token; they share the WebSocket Origin
policy, protocol parser and runtime handlers.

| Route | Result |
| --- | --- |
| `GET /agent-session/pets/:petId/snapshot` | Existing `session.snapshot.result` envelope plus `queue` state |
| `GET /agent-session/pets/:petId/events` | Live SSE, `event: message`, JSON `AgentServerMessage` data |
| `POST /agent-session/pets/:petId/messages` | Existing `AgentClientMessage` with `requestId`; JSON body, 1 MiB limit; `202 {requestId}` |

HTTP commands and SSE readers do not claim the exclusive TUI connection. The
Host owns submitted commands, so disconnecting HTTP/SSE does not stop execution.
Native Host clients read the snapshot and send `interrupt.resume` with its
interrupt ID and the kind-owned decision value. The runtime validates the same
IDs and decisions used by the TUI. `run.interrupt` targets a run by request ID
across HTTP, TUI and dispatch.

202 is acceptance, not completion. Events have no persistent replay; subscribe
before sending commands and reread the snapshot after reconnecting. Do not
blindly resubmit accepted mutations. Legacy `new_session` without a request ID
is not an HTTP command; use the current `session.new` protocol instead.

The repository's [Studio skill](../../../skills/studio/SKILL.md) provides
usage guidance for the project Node.js CLI. `pinpawo-studio channels`,
`pets list`, `queues`, `snapshot`, `events` and `dispatch` use a running Host.
Only `snapshot` and `events` read the native listener. `dispatch --json <file|->`
validates a complete Studio wire body and submits it to Studio HTTP.
See the [CLI commands](../../../services/studio/README.md#operate-a-running-host)
for connection flags and pagination.
