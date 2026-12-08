# @pinpawo/pet-agent

Shared agent runtime, orchestration, capability, and toolkit contracts for
[PinPawo Agent](https://github.com/pinpawo/pinpawo-agent).

## Install

```bash
npm install @pinpawo/pet-agent
```

The package is ESM-only and requires Node.js 24 or newer. Node 24 is validated
for this release.

## Invocation context

Create the Root graph with a LangGraph checkpointer and pass a non-empty
`threadId` to `runAgent`. The caller chooses the saver implementation.
LangGraph's `MemorySaver` is suitable for an in-process session.

Pass the Host's effective working directory and authored system sections through
`runAgent(graph, { threadId, messages, context: { workdir, systemPromptSections } })`.
Low-level graph invocations pass `configurable.thread_id` and
`context: { workdir, systemPromptSections }` in their runnable options. Reapply
context whenever you resume. `buildAgentRunnableConfig` projects the shared
options for Hosts that use the graph's streaming API directly.

Use the exported `createSubagent` for a standalone execution without a Root session.

`AgentActor` and actor fields on invocation, review and finalize contracts have
been removed. Display names and tracing user attribution stay in the Host;
PET.md supplies authored persona context.
The legacy top-level `workdir`, `runtimeEnvironment` and `execution` invocation
fields were removed. Move workdir to context, authored environment content to
`context.systemPromptSections`, and use the existing `threadId` for thread scope.

## License

[MIT](LICENSE)
