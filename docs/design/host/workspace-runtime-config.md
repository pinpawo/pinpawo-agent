# Workspace Runtime Config Design

> **Status: proposal.** Workspace registry and protocol additions described
> here are not a current contract. For shipped workdir behavior, see
> [Workdir configuration](../../reference/runtime/workdir.md).
>
> **2026-11-03 implementation note:** the earlier `capabilityArtifactRoot`
> field and artifact-directory examples below predate retirement of the old
> pipeline. They are not current Host requirements; see the
> [retirement boundary](../../reference/extensions/capability-toolkit.md#7-旧-artifact-pipeline-退役).
>
> **2026-08-25 boundary correction:** the `studio_request` protocol addition
> below is withdrawn. The TUI/host conversation protocol does not carry
> Studio dispatch. Studio has its own dispatch contract, while Resident Pet
> conversation is exposed through the host conversation adapter described
> in [Resident Pet Host Ports](../agent-runtime/resident-pet-host-ports.md).

## Context

`workdir` is currently the lowest common denominator for local execution. It is passed into chat prompts, local-machine Toolkit execution scopes, checkpoints, Studio config, Studio wiki, due-run state, and capability artifacts. That made the local runtime workdir-scoped, but it still leaves two product-level gaps:

- Chat and Studio do not know which user-facing project they belong to. They only see a path.
- App-driven flows cannot reliably focus a conversation on a specific project without starting a separate host process with a different `--workdir`.

This document introduces a Workspace layer above `workdir`. The goal is not to remove `workdir`; the goal is to make it the root path of an explicit runtime scope.

## Goals

- Give Chat and Studio a shared project/workspace identity.
- Keep user and machine secrets in global config.
- Keep project-specific runtime state under the workspace root.
- Preserve the current `--workdir` behavior while adding a clearer abstraction for App and Studio.
- Make future multi-workspace support possible without relying on process-global mutable workdir state.

## Non-Goals

- Do not move API tokens, LLM keys, browser sessions, or plugin installs into workspace directories.
- Do not require multi-workspace concurrency in the first iteration.
- Do not break existing `--workdir`, `PINPAWO_WORKDIR`, or stored `workdir` behavior.
- Do not silently infer remote repository identity or hosted app project IDs from local paths in the first iteration.

## Terminology

- **Global config**: User/machine-level configuration stored in `~/.pinpawo/config.json` and environment variables.
- **Workspace**: A user-facing project scope. It has an id, display name, and root path.
- **Runtime config**: The fully resolved local paths used by one agent runtime invocation.
- **Workdir**: The workspace root path used for relative local file, git, shell, artifact, checkpoint, and Studio state.

## Config Layers

### Global Config

Global config remains the source of truth for identity, credentials, default models, global review policy, capability directories, browser backend, and default workdir fallback.

```text
~/.pinpawo/
├── config.json
├── .env
├── local-server-token
├── capabilities/
├── plugins/
└── sessions/
```

Global config should not contain per-workspace Studio topology or chat checkpoints.

### Workspace Registry

The registry maps stable workspace ids to local roots. It is global because users need to reopen projects from local clients.

```text
~/.pinpawo/workspaces.json
```

Proposed shape:

```ts
type WorkspaceRegistryEntry = {
  id: string;
  name: string;
  rootPath: string;
  createdAt: string;
  lastOpenedAt?: string;
  metadata?: {
    repoRemote?: string;
    defaultBranch?: string;
    summary?: string;
  };
};
```

The first implementation can derive a local id from `rootPath` for backwards compatibility, then add explicit registry persistence once App workspace selection lands.

### Workspace State Root

Workspace-owned config and runtime state stays under the workspace root:

```text
<workspace.rootPath>/.pinpawo/
├── workspace.json
├── studio.json
├── pets/
├── studio-curator.md
├── studio-wiki/
├── studio-run-queue.json
└── studio-due-runs.json
```

Session state of the workspace lives under the user's home instead, one
directory per workdir (see [Workdir configuration](../../reference/runtime/workdir.md)):

```text
~/.pinpawo/workspaces/<workspace-id>/
├── workspace.json
├── capability-artifacts/
├── checkpoints-capability-v7/
├── checkpoints-tui-capability-v7/
├── checkpoints-studio-capability-v7/
├── resident-sessions/
└── tui-sessions-capability-v7.json
```

The runtime config keeps `.json` checkpoint anchor names, while `FileSaver`
maps them to extensionless content-addressed directories. The runtime reads only
the current manifest/object/ref/writes layout and does not scan legacy monolith
or shard checkpoint files.

Each thread namespace has one live checkpoint. Ordinary steps, an
`updateState` without an explicit checkpoint ID (including Host compaction),
and approval resume replace that head. An explicit LangGraph fork preserves
the head it displaces. The same rule applies to `updateState` from a selected
snapshot, including `updateState(snapshot.config, values, START)` followed by
`invoke(null, ...)`. Passing an update result directly into the next step
continues the same branch, including the steps of a bulk update or a native
copy followed by an edit. LangGraph 1.5.1 passes both kinds of update to the
saver with a checkpoint ID. FileSaver tracks the origin in the in-memory
configuration only.

When B and C both start from A, C becomes the live head and the graph can
still read A and B by ID. The [subgraph regression](../../../services/host/src/fileSaverFork.test.ts)
covers this sequence through an approval and restart.

Each [Worker delegation](../agent-runtime/run-scoped-supervisor-session.md#worker-work-item-context)
uses its own invocation namespace. Approvals resume the existing invocation.
The [Worker restart test](../../../services/host/src/agent/workerEvidence.test.ts)
checks that a new delegation reads the published notes from Root without
forking a previous Worker checkpoint. FileSaver still supports explicit forks.
A completed invocation can retain its own namespace head after GC. Starting
fresh limits model input reuse and does not delete earlier data from disk.

The namespace ref publishes the live ID on the first line and retained heads
on subsequent lines in one atomic replacement. After F forks, a settled
namespace keeps at most F + 1 snapshots and their pending writes until thread
deletion. Each ordinary step prunes superseded manifests and writes after
publication. Async writes for a newer checkpoint can arrive before its manifest
and survive that pass. Each checkpoint advance validates retained objects in
its namespace. Storage and validation cost grow with distinct retained data.
There is no fixed byte limit.

Objects are shared within a thread. The Host collects unreferenced objects
when a run settles. Startup maintenance validates the store, repeats pruning
and collects every thread. A missing referenced manifest stops cleanup.
Deleting the thread removes its entire directory, including retained heads.

The `capability-v7` suffix is the explicit checkpoint contract boundary: a
contract change (v2: unified `capability:<name>` lanes; v3: required Supervisor
`runId`; v4: typed delegation execution records; v5: per-thread objects;
v6: removal of legacy artifact result fields; v7: work item identity on Plan and independent
execution receipts) starts a new namespace instead of migrating older checkpoints.

`workspace.json` is optional at first. When present, it can hold display metadata and project background that should be injected into future chat/studio context.

## Runtime Shape

`HostRuntimeConfig` remains the execution contract. It gains an optional `workspace` identity:

```ts
type HostWorkspaceConfig = {
  id: string;
  name: string;
  rootPath: string;
};

type HostRuntimeConfig = {
  workdir: string;
  workspace?: HostWorkspaceConfig;
  stateRoot: string;
  sessionRoot: string;
  checkpointPath: string;
  tuiCheckpointPath: string;
  tuiSessionPath: string;
  capabilityArtifactRoot: string;
};
```

Studio config, Pet directories, Plugin state, and wiki paths may still live
under the same workspace root, but they are resolved by Studio/Plugin
composition and are not fields of the generic host runtime config.

Resolution order for a runtime:

```text
request.workspaceId
> request.workspaceRoot
> CLI --workspace / --workdir
> PINPAWO_WORKDIR
> ~/.pinpawo/config.json#workdir
> process.cwd()
> homedir()
```

`workdir` is the Host context shown to the Agent and supplied to review and
authorization. The model remains responsible for choosing each Tool's path or
cwd; the execution layer does not inject or rewrite those arguments. `workspace`
is the stable identity used by UI, session binding, scheduler trace, and future
project background.

## Chat Behavior

Chat should bind a session to one workspace at creation time.

Required changes:

- Extend `chat_request` and `new_session` with optional `workspaceId`.
- Resolve `workspaceId` in the local server before building chat setup.
- Include workspace identity in `/runtime`, snapshots, and session metadata.
- Include workspace id in chat thread identity to avoid cross-project checkpoint reuse.

Current thread shape:

```text
chat:<petId>:user:<userId>
```

Target shape:

```text
chat:<workspaceId>:pet:<petId>:user:<userId>
```

Existing sessions without a workspace id should keep using the legacy key until the user starts a new workspace-bound session.

## Studio Behavior

Studio should resolve config from the active workspace:

```text
<workspace.rootPath>/.pinpawo/studio.json
<workspace.rootPath>/.pinpawo/pets/
<workspace.rootPath>/.pinpawo/studio-wiki/
```

The runtime does not probe `~/.pinpawo/studio.json` as a fallback. In workspace-aware mode, missing workspace Studio config should produce an explicit "Studio not configured for this workspace" error naming the canonical path. Users who need historical data must copy it before upgrading rather than relying on a resident runtime migration path.

Studio run identity and due-run trace should include workspace id as well as workdir:

```ts
type StudioRunIdentity = {
  runId: string;
  conversationId: string;
  idempotencyKey: string;
  workspaceId?: string;
  workdir: string;
};
```

## Local-machine Toolkit Runtime

The local-machine Toolkit implementations no longer carry a process-global
mutable workdir or create execution bindings solely to rewrite Tool input. The
canonical boundary is defined in [Host / Agent / Capability / Toolkit relationships](../host-agent-capability-toolkit.md).

The generic execution scope may still carry workdir for a Toolkit Runtime that
owns a workspace-bound resource, but it is not a Tool-argument binding mechanism:

```ts
buildLocalChatAgentInput({ workdir: runtimeConfig.workdir });
buildReviewContext({ workdir: runtimeConfig.workdir });
tool.invoke(modelGeneratedInput);
```

Every Chat/Studio invocation uses the same workspace-bound workdir for the Agent
prompt and review context. The model emits the concrete relative path, absolute
path, or cwd required by the Tool contract. Supporting another workspace must not
be implemented by wrapping Tools, rewriting their input, or creating a Runtime
whose only purpose is to carry workdir.

## Protocol Additions

Client messages:

```ts
type WorkspaceRequestScope = {
  workspaceId?: string;
  workspaceRoot?: string;
};

type ChatRequestMessage = {
  type: 'chat_request';
  requestId: string;
  message: string;
  userId?: string;
} & WorkspaceRequestScope;

type StudioRequestMessage = {
  // Withdrawn: retained only to show the original proposal.
  type: 'studio_request';
  requestId: string;
  userRequest: string;
  runId?: string;
  conversationId?: string;
} & WorkspaceRequestScope;
```

Server/runtime responses should expose:

```json
{
  "workdir": "/repo",
  "workspace_id": "local-...",
  "workspace_name": "pinpawo-agent",
  "workspace_root": "/repo"
}
```

## Migration Plan

1. Attach workspace metadata to `HostRuntimeConfig` while preserving existing `workdir` behavior.
2. Expose workspace metadata in `/runtime` and TUI/app snapshots.
3. Add a `WorkspaceRegistry` backed by `~/.pinpawo/workspaces.json`.
4. Extend local protocol to accept `workspaceId` for chat and studio requests.
5. Bind chat sessions/checkpoints to workspace id.
6. Make Studio legacy config fallback opt-in or migration-only.
7. Align Agent and review/authorization workdir context without Tool input rewriting.
8. Add App/Desktop UI for selecting, opening, and registering workspaces.

## Validation

- Runtime config tests verify stable workspace identity over existing workdir paths.
- `/runtime` endpoint tests verify workspace metadata is visible to clients.
- Chat tests should cover workspace-bound thread ids before protocol fields become active.
- Studio tests should cover workspace config lookup, missing config errors, and legacy migration hints.
- Tool tests should verify that model-provided path and cwd values reach execution unchanged.
