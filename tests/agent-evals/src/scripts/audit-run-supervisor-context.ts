import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { createRunSupervisorAgent } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent';
import {
  AIMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import { toJsonSchema } from '@langchain/core/utils/json_schema';
import type { StructuredTool } from '@langchain/core/tools';
import { createCapabilityDisclosureState } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityDisclosure.ts';
import type { CapabilityCatalog } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityCatalog.ts';
import type {
  RunSupervisorInput,
  RunSupervisorMode,
} from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner.ts';
import { supervisorFixture } from '../supervisor-fixtures';
import { setAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages/index.ts';

const userRequest = 'Review the repository issue, implement the required fix, and report the verified result.';

const catalog: CapabilityCatalog = {
  registryDigest: 'audit-registry-digest',
  capabilityNames: ['general', 'repository'],
  entries: [{
    capabilityName: 'general',
    description: 'Handle ordinary tasks.',
    toolkits: [],
    content: '# General\n\nHandle ordinary tasks.',
  }, {
    capabilityName: 'repository',
    description: 'Inspect, edit, and verify repository changes.',
    toolkits: [],
    content: '# Repository\n\nInspect, edit, and verify repository changes.',
  }],
};

const disclosure = createCapabilityDisclosureState({
  catalog,
  seedCapabilityNames: ['repository'],
});

const privateLaneMessage = new AIMessage({
  id: 'audit-private-lane-message',
  content: 'Private executor reasoning that must not enter Supervisor context.',
});
setAgentMessageMetadata(privateLaneMessage, {
  lane: 'capability:repository',
  runId: 'audit-active-run',
  delegationId: 'audit-active-delegation',
});

function buildInput(mode: RunSupervisorMode): RunSupervisorInput {
  const fixture = supervisorFixture({ catalog, runId: 'audit-run', goal: userRequest,
    task: mode === 'boundary' ? 'Implement and verify the identified change.' : undefined,
    capability: 'repository', evidence: mode === 'boundary' ? 'The change is implemented and focused tests pass.' : undefined,
    remaining: mode === 'boundary' ? [{ capability: 'general', objective: 'Report the verified result to the user.' }] : [],
  });
  return { ...fixture, capabilityDisclosure: disclosure, messages: [...fixture.messages, privateLaneMessage] };
}

function renderTool(tool: StructuredTool) {
  return JSON.stringify({
    name: tool.name,
    description: tool.description,
    parameters: toJsonSchema(tool.schema),
  }, null, 2);
}

async function renderMode(mode: RunSupervisorMode) {
  const input = buildInput(mode);
  let messages: BaseMessage[] = [];
  let tools: StructuredTool[] = [];
  class AuditModel extends BaseChatModel {
    _llmType() { return 'context-audit'; }
    bindTools(bound: StructuredTool[]) { tools = bound; return this; }
    async _generate(inputMessages: BaseMessage[]) {
      messages = inputMessages;
      const message = new AIMessage('Audit complete.');
      return { generations: [{ message, text: message.text }] };
    }
  }
  await createRunSupervisorAgent({ model: new AuditModel({}) }).invoke(input);
  console.log(`\n## ${mode.toUpperCase()} MODE`);
  console.log('\n### MODEL MESSAGES');
  messages.forEach((message, index) => {
    console.log(`\n[${index + 1}] ${message.type}${message.id ? ` (${message.id})` : ''}`);
    console.log(typeof message.content === 'string' ? message.content : JSON.stringify(message.content, null, 2));
    if (AIMessage.isInstance(message) && message.tool_calls?.length) {
      console.log(JSON.stringify(message.tool_calls, null, 2));
    } else if (ToolMessage.isInstance(message)) {
      console.log(`tool_call_id: ${message.tool_call_id}`);
    }
  });
  console.log('\n### PROVIDER TOOLS');
  tools.forEach((tool) => {
    console.log(`\n${renderTool(tool)}`);
  });
}

console.log(`# Run Supervisor Context Audit

A local model records the messages and bound tools it receives from the production Supervisor.

Audit in this order:
1. Goal: the shared system message describes the Supervisor’s role and decision objective.
2. Evidence: follow the user request, tool calls, receipts and available progress facts in the order sent.
3. Actions: Entry and Boundary expose the same four tools; their descriptions explain when each action applies.
4. Arguments: schemas describe data to serialize, without adding competing decision policy.
5. Scope: private executor-lane messages are absent; accepted main-history conclusions remain visible.
6. Runtime: code validates identities and shapes only; semantic completion remains the Supervisor's decision.`);

await renderMode('entry');
await renderMode('boundary');
