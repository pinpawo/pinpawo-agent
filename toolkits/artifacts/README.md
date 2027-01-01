# Artifacts Toolkit

`@pinpawo-toolkit/artifacts` provides `publish_artifact(path, title?)`,
`list_artifacts()` and `download_artifact(uri, path?)`. A Capability must include
`artifacts` in `uses`. The Host creates the Toolkit with `createArtifactsToolkit`
and supplies its `ArtifactStore`, `ArtifactSourceReader` and
`ArtifactDownloadWriter` adapters.

Publishing takes a local file, saves a snapshot, and returns a stable
`artifact://` reference. Each new delegation starts with an empty `publishedRefs`
list, even for the same work item. Resuming an approval preserves the list.
Each successful `publish_artifact` call updates it through a native `Command`.
The reducer merges publications by URI in publication order. The ToolMessage
carries the `ArtifactRef` receipt. The Toolkit’s `getResult(state)` validates the
accumulated references and returns `{ deliverables }` for the Capability to collect.

Toolkit instructions guide the model to select files for delivery according to
the task when it creates a file or receives a local path from another tool.
The Capability’s `uses` declaration supplies these instructions and tools.

Files over 100 MiB produce a publication error. Store adapters enforce the same
`MAX_ARTIFACT_BYTES` limit for direct calls and remove incomplete uploads.

Listing uses the execution scope’s session ID. Downloads accept a shared stable
reference from any session. The Host resolves an omitted destination into the
current session’s temporary directory and resolves relative paths against the
execution workdir. Downloads need no review, including explicit workdir and
temporary destinations. Download writers must consume the stream and remove
incomplete files on error or cancellation.

Store adapters use temporary signed URLs for the current download; published
snapshots use stable `artifact://` references.
