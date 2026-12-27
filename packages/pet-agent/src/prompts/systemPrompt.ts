import type { SystemMessage } from '@langchain/core/messages';
import { createMiddleware } from 'langchain';
import { agentRuntimeContextSchema, type AgentRuntimeContext } from '../runtime/context';
import { systemPromptSectionsSchema, type SystemPromptSection } from '../types/systemPrompt';

type SectionRenderer = (section: SystemPromptSection) => string;

/** Resolve and validate the complete set, including IDs shared across sources. */
export function resolveSystemPromptSections(
  context: AgentRuntimeContext,
  executionSections: readonly SystemPromptSection[] = [],
): readonly SystemPromptSection[] {
  const workdir = agentRuntimeContextSchema.parse(context).workdir;
  return systemPromptSectionsSchema.parse([
    ...(context.systemPromptSections ?? []),
    ...(workdir ? [{
      id: 'framework:workdir',
      owner: 'framework',
      content: `## Working directory
Current working directory: ${JSON.stringify(workdir)}
Relative paths are relative to the current working directory by default.`,
    }] : []),
    ...executionSections,
  ]);
}

/** Compose without flattening blocks, discarding metadata, or mutating the role message. */
export function composeSystemPrompt(
  role: SystemMessage,
  context: AgentRuntimeContext = {},
  executionSections: readonly SystemPromptSection[] = [],
  renderSection: SectionRenderer = section => section.content,
): SystemMessage {
  const sections = resolveSystemPromptSections(context, executionSections);
  if (!sections.length) return role;
  const separator = role.content === '' ? '' : '\n\n';
  return role.concat(`${separator}${sections.map(renderSection).join('\n\n')}`);
}

/** Shared implementation; only execution-local sections may be captured by its factory. */
export function createSystemPromptMiddleware(
  executionSections: readonly SystemPromptSection[] = [],
  renderSection?: SectionRenderer,
) {
  const sections = systemPromptSectionsSchema.parse(executionSections);
  return createMiddleware({
    name: 'SystemPrompt',
    contextSchema: agentRuntimeContextSchema,
    wrapModelCall: (request, handler) => handler({
      ...request,
      systemMessage: composeSystemPrompt(
        request.systemMessage,
        request.runtime.context,
        sections,
        renderSection,
      ),
    }),
  });
}

export const systemPromptMiddleware = createSystemPromptMiddleware();
