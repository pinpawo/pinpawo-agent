import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command, ReducedValue, StateSchema } from '@langchain/langgraph';
import { isSourceReference, type SourceReference } from '@pinpawo/agent-contracts';
import type { SubagentExecutionScope } from '@pinpawo/pet-agent';
import { z } from 'zod';
import { z as stateZod } from 'zod/v4';

type Selection = { delegationId: string; reference: SourceReference };
type CitationState = { messages?: BaseMessage[]; selectedSourceRefs?: Selection[] };

export const fileSourceState = new StateSchema({
  selectedSourceRefs: new ReducedValue<Selection[], Selection[]>(
    stateZod.array(stateZod.object({
      delegationId: stateZod.string(),
      reference: stateZod.custom<SourceReference>(isSourceReference),
    })).default([]) as never, {
      reducer: (current, next) => {
        const ids = new Set(current.map(entry => JSON.stringify(entry)));
        return [...current, ...next.filter(entry => {
          const key = JSON.stringify(entry);
          if (ids.has(key)) return false;
          ids.add(key);
          return true;
        })];
      },
    }),
});

export function sourceReferencesForDelegation(state: Readonly<Record<string, unknown>>, delegationId: string) {
  return ((state as CitationState).selectedSourceRefs ?? [])
    .filter(entry => entry.delegationId === delegationId).map(entry => entry.reference);
}

export function workspaceSourcePath(path: string, workdir: string) {
  const canonical = realpathSync(path);
  const fromRoot = relative(realpathSync(workdir), canonical);
  if (!fromRoot || fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) return null;
  return { canonical, relative: fromRoot.split(sep).join('/') };
}

export const citeSourceTool = tool(({ path, startLine, endLine }, runtime: ToolRuntime<CitationState>) => {
  const { delegationId } = (runtime.context as { executionScope?: SubagentExecutionScope } | undefined)?.executionScope ?? {};
  if (!delegationId || !runtime.toolCallId) return 'Source citations require a delegated work item.';
  if (endLine < startLine) return 'End line must be at or after the start line.';
  for (const message of [...(runtime.state.messages ?? [])].reverse()) {
    if (!ToolMessage.isInstance(message) || message.name !== 'view_file_chunk' || message.status === 'error') continue;
    const observed = message.artifact;
    if (!isSourceReference(observed) || observed.path !== path
      || startLine < observed.startLine || endLine > observed.endLine) continue;
    const reference = { ...observed, startLine, endLine };
    return new Command({ update: {
      selectedSourceRefs: [{ delegationId, reference }],
      messages: [new ToolMessage({ name: 'cite_source', tool_call_id: runtime.toolCallId,
        content: JSON.stringify(reference) })],
    } });
  }
  return 'No observed file chunk covers that path and line range. Read the range with view_file_chunk first.';
}, {
  name: 'cite_source',
  description: 'Attach a source citation from a previously read text file to this delegation result. Select only the exact lines supporting the result; use the workspace-relative path reported by view_file_chunk.',
  schema: z.object({
    path: z.string().min(1),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
  }).strict(),
});
