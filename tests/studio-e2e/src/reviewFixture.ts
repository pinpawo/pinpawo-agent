import assert from 'node:assert/strict';
import { parseAgentSessionSnapshot } from '@pinpawo/agent-session';
import type { PetSessionSnapshot } from 'pinpawo/host-runtime';
import { AIMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { FakeToolCallingModel } from 'langchain';
import { z } from 'zod';
import { buildReviewSpec, compileAgentRegistry,
  defineInstructionDocument, type AgentModels } from '@pinpawo/pet-agent';
import { withScriptedDelegation } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import type { AgentChannelSetup } from '../../../services/host/src/agent/agentChannel';
import { HostGraphService } from '../../../services/host/src/agent/agentGraphService';

export async function waitFor(done: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 1000; i++) { if (await done()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error('Timed out waiting for review/dispatch completion.');
}

async function readStudioSnapshotFrame(url: string, headers: Record<string, string>) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  let data = '';
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error('Missing Studio Session snapshot.');
      data += decoder.decode(value, { stream: true });
      const frame = data.match(/event: agent\.session\ndata: ([^\n]+)\n\n/);
      if (frame) return JSON.parse(frame[1]!);
    }
  } finally {
    await reader.cancel();
  }
}

export async function readStudioSnapshot(endpoint: string, authToken: string, sessionId: string) {
  const url = (path: string) =>
    `${endpoint}/pet-sessions/${path}?petId=one&sessionId=${encodeURIComponent(sessionId)}`;
  const headers = { Authorization: `Bearer ${authToken}` };
  const response = await fetch(url('snapshot'), { headers });
  assert.equal(response.status, 200);
  const { petId, snapshot } = await response.json();
  assert.equal(petId, 'one');
  assert.equal(snapshot.session.sessionId, sessionId);
  assert.equal('reviewSubmission' in snapshot.session || 'reviewDispatchReceipt' in snapshot.session, false);
  const frame = await readStudioSnapshotFrame(url('events'), headers);
  assert.deepEqual(Object.keys(frame).sort(), ['requestId', 'snapshot', 'type']);
  assert.equal(frame.type, 'session.snapshot.result');
  assert.equal('reviewDispatchReceipt' in frame.snapshot, 'reviewDispatchReceipt' in snapshot);
  assert.deepEqual(frame.snapshot.reviewDispatchReceipt, snapshot.reviewDispatchReceipt);
  assert.deepEqual(frame.snapshot.session.pendingInterrupt, snapshot.session.pendingInterrupt);
  assert.equal('reviewDispatchReceipt' in frame.snapshot.session, false);
  // The generic protocol still parses the inner snapshot but does
  // not project the Studio-only sibling field.
  const generic = parseAgentSessionSnapshot(snapshot);
  assert.ok(generic && !('reviewDispatchReceipt' in generic));
  return snapshot as PetSessionSnapshot;
}

export function scriptedReviewGraph({ askFirst = false, chained = false, holdTool }: {
  askFirst?: boolean; chained?: boolean; holdTool?: Promise<void>;
} = {}) {
  const pauses = new Map<string, { runId: string; threadId?: string }>();
  const supervisorRuns: string[] = [];
  const streams: { threadId?: string; resume?: string }[] = [];
  let failPreflight = false;
  let entryCalls = 0, toolRuns = 0, finalizes = 0;
  const rawTool = tool(async () => {
    toolRuns++;
    await holdTool;
    return 'executed';
  }, {
    name: 'reviewed_action', description: 'Review action.', schema: z.object({}),
  });
  const registry = compileAgentRegistry({
    toolkits: [{ name: 'local', description: 'Local.', tools: [{ tool: rawTool, review: {
      request: () => buildReviewSpec({ view: { kind: 'plain', body: 'Authorize?' }, options: [
        { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
        { id: 'reject', label: 'Reject', decision: { type: 'reject', message: 'Do not execute.' } },
      ] }),
    } }] }],
    capabilities: [{ name: 'general', description: 'General.', uses: ['local'],
      instructions: defineInstructionDocument({ content: 'Inspect and report.' }),
      lifecycle: { finalize: () => { finalizes++; } },
    }],
  });
  const planAt = askFirst ? 2 : 1;
  const entry = { bindTools: () => ({ invoke: async () => {
    entryCalls++;
    if (entryCalls < planAt) return new AIMessage('Which destination?');
    return new AIMessage({ content: '', tool_calls: [{ id: `entry-${entryCalls}`,
      name: entryCalls === planAt ? 'plan_request' : 'continue',
      args: entryCalls === planAt ? { goal: 'Inspect and report.' } : {},
    }] });
  } }) } as unknown as AgentModels['act'];
  const graphConfig: Omit<AgentChannelSetup['graphConfig'], 'checkpoint'> = {
    models: { act: entry, answer: entry, subagent: new FakeToolCallingModel({
      toolCalls: [
        [{ id: 'reviewed-action', name: 'reviewed_action', args: {} }],
        ...(chained ? [[{ id: 'second-action', name: 'reviewed_action', args: {} }]] : []),
        [],
      ],
    }) },
    runSupervisorRunner: withScriptedDelegation({ invoke: async (input) => {
      supervisorRuns.push(input.runId);
      const supervisorCalls = supervisorRuns.length;
      if (supervisorCalls === 1) return { name: 'submit_work', args: { source: 'plan', tasks: [
        { capability: 'general', objective: 'Inspect.' }, { capability: 'general', objective: 'Report.' },
      ] } };
      assert.deepEqual(input.state.plan.map(item => item.objective), ['Inspect.', 'Report.']);
      return { reply: `Fresh input ${supervisorCalls}: ${input.userRequest}` };
    } }),
  };
  // Use the production Host adapter for native input construction, run binding
  // and resume. Only the models, registry and injected read failure are local.
  class OfflineGraph extends HostGraphService {
    private offline(setup: AgentChannelSetup) {
      return { ...setup, registry, graphConfig: { ...graphConfig, checkpoint: setup.graphConfig.checkpoint } };
    }
    override async readThreadState(setup: AgentChannelSetup) {
      if (failPreflight) {
        failPreflight = false;
        throw new Error('Read failed before Command.');
      }
      const state = await super.readThreadState(this.offline(setup));
      if (state.pendingInterrupt) {
        assert.ok(state.runId);
        pauses.set(state.pendingInterrupt.interruptId, { runId: state.runId, threadId: setup.input.threadId });
      }
      return state;
    }
    override stream(...[setup, resume, usage]: Parameters<HostGraphService['stream']>) {
      streams.push({ threadId: setup.input.threadId, resume: resume?.interruptId });
      return super.stream(this.offline(setup), resume, usage);
    }
  }
  return {
    createGraphService: () => new OfflineGraph(),
    pauses, streams, supervisorRuns,
    failNextRead: () => { failPreflight = true; },
    counts: () => [entryCalls, supervisorRuns.length, toolRuns, finalizes],
    get toolRuns() { return toolRuns; },
  };
}
