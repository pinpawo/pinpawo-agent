import { ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command, ReducedValue, StateSchema } from '@langchain/langgraph';
import { isDeliverable, parseArtifactUri, parseDeliverables, type Deliverable } from '@pinpawo/agent-contracts';
import {
  defineToolkit,
  readToolExecutionContext,
  ReviewPolicies,
  type AgentToolkit,
} from '@pinpawo/pet-agent';
import { z } from 'zod';
import { z as stateZod } from 'zod/v4';
import { limitArtifactBody, MAX_ARTIFACT_BYTES } from './body';
import type { ArtifactDownloadWriter, ArtifactSourceReader, ArtifactStore } from './ports';

export { MAX_ARTIFACT_BYTES, limitArtifactBody } from './body';
export type { ArtifactStore, ArtifactSourceReader, ArtifactDownloadWriter } from './ports';
export const ARTIFACTS_TOOLKIT_NAME = 'artifacts';

const artifactsStateSchema = new StateSchema({
  publishedRefs: new ReducedValue<Deliverable[], Deliverable[]>(
    stateZod.array(stateZod.custom<Deliverable>(isDeliverable)).default([]) as never,
    { reducer: (current, next) => [...current, ...next]
      .filter((reference, index, references) => references.findIndex(other => other.uri === reference.uri) === index) },
  ),
});

export type ArtifactsToolkitDependencies = {
  store: ArtifactStore;
  sourceReader: ArtifactSourceReader;
  downloadWriter: ArtifactDownloadWriter;
};

function executionContext(config: unknown) {
  const { agentSessionId, workdir } = readToolExecutionContext(config);
  if (!agentSessionId) throw new Error('Artifact tools require an Agent session (threadId).');
  return { threadId: agentSessionId, workdir };
}

export function createArtifactsToolkit(deps: ArtifactsToolkitDependencies): AgentToolkit {
  const publish = tool(async ({ path, title }, config: ToolRuntime) => {
    const { threadId, workdir } = executionContext(config);
    const source = await deps.sourceReader({ path, workdir });
    const ref = await deps.store.put({
      threadId, name: source.name, mimeType: source.mimeType,
      ...(title !== undefined ? { title } : {}), body: limitArtifactBody(source.body, config.signal),
    });
    parseArtifactUri(ref.uri);
    const publishedRefs = parseDeliverables([{
      uri: ref.uri, ...(ref.title !== undefined ? { title: ref.title } : {}),
    }]);
    return new Command({ update: {
      publishedRefs,
      messages: [new ToolMessage({
        name: 'publish_artifact', tool_call_id: config.toolCall?.id ?? config.toolCallId,
        content: JSON.stringify(ref),
        artifact: ref,
      })],
    } });
  }, {
    name: 'publish_artifact',
    description: `将一个已存在的普通本地文件发布为快照，单文件上限 ${MAX_ARTIFACT_BYTES / 1024 / 1024} MiB。成功后返回稳定引用并登记为本次交付附件来源。后续本地修改不会更新该快照。`,
    schema: z.object({
      path: z.string().min(1).refine((path) => !/^[a-z][a-z0-9+.-]*:\/\//i.test(path), 'A local file path is required.'),
      title: z.string().optional(),
    }).strict(),
  });

  const list = tool(async (_input, config) => {
    const { threadId } = executionContext(config);
    return JSON.stringify(await deps.store.list(threadId));
  }, {
    name: 'list_artifacts',
    description: '列出当前 Agent 会话已发布的快照。查询本身不会把旧快照加入本次交付。',
    schema: z.object({}).strict(),
  });

  const download = tool(async ({ uri, path }, config) => {
    const { threadId, workdir } = executionContext(config);
    parseArtifactUri(uri);
    const fetched = await deps.store.fetch(uri);
    let body: ReadableStream<Uint8Array>;
    if ('body' in fetched) {
      body = fetched.body;
    } else {
      const response = await fetch(fetched.url, { signal: config.signal });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`Artifact download failed (${response.status}).`);
      }
      body = response.body;
    }
    const destination = await deps.downloadWriter({
      threadId, workdir, ref: fetched.ref,
      ...(path !== undefined ? { path } : {}), body: limitArtifactBody(body, config.signal), signal: config.signal,
    });
    return JSON.stringify({ path: destination, ref: fetched.ref });
  }, {
    name: 'download_artifact',
    description: '免审下载共享的 artifact:// 引用到本地。默认省略 path，使用本会话独立的临时位置。指定路径可能替换已有文件，覆盖前先确认授权。按返回路径读取。下载不会登记本次交付。',
    schema: z.object({ uri: z.string().min(1), path: z.string().min(1).optional() }).strict(),
  });

  return defineToolkit({
    name: ARTIFACTS_TOOLKIT_NAME,
    description: 'Explicitly publish local file snapshots, list this session’s artifacts, and download shared references.',
    stateSchema: artifactsStateSchema,
    getResult: state => ({ deliverables: parseDeliverables(state.publishedRefs) }),
    tools: [
      { tool: publish, review: ReviewPolicies.never() },
      { tool: list, review: ReviewPolicies.never() },
      { tool: download, review: ReviewPolicies.never() },
    ],
    instructions: [
      '本次需要交付附件时，无论文件由你创建还是工具返回路径，都要核对版本，用 publish_artifact 发布选定文件。同一委派中已发布的同一版本无需重复发布。只要求本地修改或检查时不发布。',
      '发布的引用由运行时作为 deliverables 管理。正文用文件名或标题，不写 artifact://。其他来源的链接遵循来源工具的约定。',
      '查本会话快照用 list_artifacts。需要读取共享的 artifact:// 文件时用 download_artifact，再读取返回的本地路径。其他会话明确分享的引用也可下载。要求重新交付旧版本时，核对原快照，必要时下载后重新发布。',
    ].join('\n'),
  });
}
