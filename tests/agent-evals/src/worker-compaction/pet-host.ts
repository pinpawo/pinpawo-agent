import assert from 'node:assert/strict';
import { homedir, hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { MemorySaver } from '@langchain/langgraph';
import { petDocumentSystemPromptSection } from '../../../../packages/pet-agent/src/prompts/petDocument';
import { buildLocalChatAgentInput } from '../../../../services/host/src/agent/agentChannel';
import { loadPetDocumentFile, resolveChatPetDocumentPath } from '../../../../services/host/src/config/petDocument';
import { buildHostRuntimeConfig } from '../../../../services/host/src/config/runtimeConfig';
import { createTestModelServerDeps } from '../../../../services/host/src/testing/modelProfiles';

// Use Chat's real context assembly. Only the resulting invocation context is
// retained. The eval runner supplies the graph's registry, models and budgets.
export async function petHostContext() {
  const directory = fileURLToPath(new URL('./fixtures/pet-identity/', import.meta.url));
  const petDocument = await loadPetDocumentFile(resolveChatPetDocumentPath(directory));
  assert.ok(petDocument, 'Missing eval PET.md');
  const { modelProfiles, toolAuthorizationMode, autoAuthorizationSafetyLevel } = createTestModelServerDeps();
  const { input } = buildLocalChatAgentInput({
    context: { pet: { id: 'pet-identity', name: '小禾' } },
    petDocument,
    userMessage: '',
    threadId: 'pet-identity',
    sessionStartedAt: '2026-01-15T09:00:00+08:00',
    timezone: 'Asia/Shanghai',
    checkpoint: new MemorySaver(),
    llmConfig: modelProfiles.resolve(),
    hostConfig: { runtimeConfig: buildHostRuntimeConfig(directory), toolAuthorizationMode, autoAuthorizationSafetyLevel },
  });
  const sections = input.context?.systemPromptSections;
  assert.ok(sections);
  assert.deepEqual(sections.find(s => s.id === 'pet:document'), petDocumentSystemPromptSection(petDocument));
  assert.ok(sections.some(s => s.id === 'host:runtime-environment'));

  // Avoid sending or tracing personal paths and machine names.
  const systemPromptSections = sections.map(section => {
    if (section.id !== 'host:runtime-environment') return section;
    let content = section.content.replaceAll(hostname(), 'eval-host').replaceAll(homedir(), '/home/eval');
    if (process.env.SHELL) content = content.replaceAll(process.env.SHELL, '/bin/sh');
    return { ...section, content };
  });
  return { workdir: '/workspace/pet-identity', systemPromptSections };
}
