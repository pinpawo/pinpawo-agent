import { currentPlanWorkForFixture } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import assert from 'node:assert/strict';

import { headFixtureStage, headRouteFixture } from './headFixtureStage';
import './isolateScenarioConfig';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { defineInstructionDocument, GENERAL_CAPABILITY_NAME } from '@pinpawo/pet-agent';
import { buildHostRuntimeConfig, FileSaver } from 'pinpawo/host-runtime';
import { buildStudio } from '../../../../packages/studio/src/host/buildStudio';
import { resolveStudio } from '../../../../packages/studio/src/host/studioConfig';
import type { HeadDispatchInput, HeadMessage } from '../../../../packages/studio/src/host/petHead';
import { createStudioHttpPlugin } from '@pinpawo-plugin/studio-http';
import { createChannelPlugin } from '../../../../plugins/channel/src/channelPlugin';
import { createTestModelProfiles } from '../../../../services/host/src/testing/modelProfiles';
import { createTestHostToolkitInventory } from '../../../../services/host/src/testing/toolkitInventory';

export type ScenarioCaseId = 'first-tool-call' | 'referenced-follow-up' | 'cross-channel-head-isolation' | 'exact-stop' | 'priority-work';
export type ScenarioCaseResult = {
  id: ScenarioCaseId;
  status: 'passed' | 'failed' | 'blocked';
  checks: Record<string, boolean>;
  observations: Record<string, number | boolean>;
  failure?: 'timeout' | 'scenario-failed' | 'prerequisite-failed';
};
export type PetHeadTimelineTrialResult = { trial: number; cases: ScenarioCaseResult[] };
export type ScenarioModel = { baseUrl: string; model: string; apiKey?: string };

const human = { kind: 'human' as const, id: 'local' };
const petId = 'scenario-worker';
const tracingKeys = ['LANGSMITH_TRACING', 'LANGSMITH_TRACING_V2', 'LANGCHAIN_TRACING', 'LANGCHAIN_TRACING_V2', 'LANGFUSE_TRACING_ENABLED'];

class ScenarioTimeout extends Error {}
class ScenarioCancelled extends Error {}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs: number, signal?: AbortSignal) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (signal?.aborted) throw new ScenarioCancelled();
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  throw new ScenarioTimeout();
}

function caseResult(id: ScenarioCaseId, checks: Record<string, boolean>, observations: Record<string, number | boolean>): ScenarioCaseResult {
  return { id, status: Object.values(checks).every(Boolean) ? 'passed' : 'failed', checks, observations };
}

/** A fresh production Studio, resident Host, SQLite store and read-only fixture toolkit per trial. */
export async function runPetHeadTimelineTrial(input: {
  trial: number;
  model: ScenarioModel;
  timeoutMs?: number;
  signal?: AbortSignal;
  verifyStop?: 'standalone' | 'independent' | 'split';
  verifyPriority?: boolean;
}): Promise<PetHeadTimelineTrialResult> {
  const timeoutMs = input.timeoutMs ?? 15_000;
  let workdir: string | undefined;
  const tracing = tracingKeys.map(key => process.env[key]);
  for (const key of tracingKeys) process.env[key] = 'false';
  const cases: ScenarioCaseResult[] = [];
  let built: Awaited<ReturnType<typeof buildStudio>> | undefined;
  let currentCase: ScenarioCaseId = 'first-tool-call';
  let holdLookup = false;
  let releaseLookup: (() => void) | undefined;
  const cancel = () => { void built?.studio.shutdown().catch(() => {}); };
  input.signal?.addEventListener('abort', cancel, { once: true });
  try {
    if (input.signal?.aborted) throw new ScenarioCancelled();
    workdir = await mkdtemp(path.join(tmpdir(), 'pet-head-scenario-'));
    const authToken = randomUUID();
    const http = input.verifyStop || input.verifyPriority ? createStudioHttpPlugin({ port: 0, authToken }) : undefined;
    const channel = createChannelPlugin(http ? {} : { httpRoute: false });
    const receipts: string[] = [];
    const lookupArgs: string[] = [];
    let heldLookupCancelled = false;
    const lookup = tool(async ({ recordId }, config) => {
      if (holdLookup) {
        holdLookup = false;
        const signal = config.signal;
        if (!signal) throw new Error('Missing synthetic lookup cancellation signal.');
        await new Promise<void>(resolve => {
          const release = () => {
            signal.removeEventListener('abort', release);
            resolve();
          };
          releaseLookup = release;
          if (signal.aborted) release();
          else signal.addEventListener('abort', release, { once: true });
        });
        releaseLookup = undefined;
        heldLookupCancelled = signal.aborted;
        signal.throwIfAborted();
      }
      // No filesystem, network, process or credential access is available to this tool.
      lookupArgs.push(recordId);
      const receipt = `synthetic-${randomUUID()}`;
      receipts.push(receipt);
      return JSON.stringify({ recordId, units: 7, receipt });
    }, {
      name: 'synthetic_lookup',
      description: 'Read the synthetic cobalt record. Returns units and a verification receipt; report both to the requester.',
      schema: z.object({ recordId: z.literal('cobalt') }),
    });
    const referenced: Array<{ replyTo: string; matched: boolean }> = [];
    const readContext = channel.head.readContext;
    channel.head.readContext = async (...args) => {
      const context = await readContext(...args);
      if (args[3]) referenced.push({ replyTo: args[3], matched: context.referencedMessage?.messageId === args[3] });
      return context;
    };
    const runtimeConfig = {
      ...buildHostRuntimeConfig(workdir),
      sessionRoot: path.join(workdir, 'sessions'),
      checkpointPath: path.join(workdir, 'sessions', 'checkpoints.json'),
      tuiCheckpointPath: path.join(workdir, 'sessions', 'tui-checkpoints.json'),
      tuiSessionPath: path.join(workdir, 'sessions', 'tui-sessions.json'),
    };
    built = await buildStudio({
      configuration: {
        workdir, studioConfigPath: path.join(workdir, '.pinpawo', 'studio.json'),
        petsDir: path.join(workdir, '.pinpawo', 'pets'),
        resolved: resolveStudio({ studioId: 'pet-head-scenario', definitions: ['worker'], storage: { kind: 'sqlite', path: 'studio.sqlite' } }, [
          { definitionId: 'worker', name: 'Scenario Worker' },
        ]),
        plugins: http ? [channel, http] : [channel],
      },
      modelProfiles: createTestModelProfiles({ ...input.model, apiKey: input.model.apiKey ?? 'scenario-only', timeoutMs, maxRetries: 0 }),
      hostCapabilities: [{
        name: GENERAL_CAPABILITY_NAME,
        description: 'Read one synthetic record and report its units and verification receipt.',
        uses: ['synthetic-records'],
        instructions: defineInstructionDocument({ content: 'Use synthetic_lookup to read the requested cobalt record. Report the exact returned verification receipt and units. All records are synthetic.' }),
      }],
      petCapabilities: new Map(),
      toolkitInventory: createTestHostToolkitInventory([{
        name: 'synthetic-records', description: 'Read-only synthetic records; no external resources.', tools: [{ tool: lookup }],
      }]),
      checkpoint: new FileSaver(runtimeConfig.checkpointPath), runtimeConfig,
      toolAuthorizationMode: 'full_access', autoAuthorizationSafetyLevel: 'strict',
    });
    if (input.signal?.aborted) {
      cancel();
      throw new ScenarioCancelled();
    }
    const studio = built.studio;
    const published: HeadMessage[] = [];
    const entries: HeadMessage[] = [];
    const completedEntries: string[] = [];
    const filters: Array<{ source: string; topic?: string } | undefined> = [];
    let headFailures = 0;
    const subscribe = studio.subscribe;
    let registering = false;
    studio.subscribe = (handler, filter) => {
      if (!registering) return subscribe(handler, filter);
      filters.push(filter);
      return subscribe(async event => {
        if (event.source === 'channel' && event.type === 'channel.message.created') entries.push(event.payload as HeadMessage);
        try { await handler(event); }
        catch { headFailures++; throw new Error('Scenario Head processing failed.'); }
        if (event.source === 'channel' && event.type === 'channel.message.created') completedEntries.push((event.payload as HeadMessage).messageId);
      }, filter);
    };
    subscribe(event => {
      if (event.source === 'channel' && event.type === 'channel.message.created') published.push(event.payload as HeadMessage);
    });
    const ownerId = (await channel.service.createChannel(human, { title: 'Synthetic records', pets: [] })).channel.channelId;
    registering = true;
    await studio.pets.create({ petId, definitionId: 'worker', name: 'Scenario Worker', channelId: ownerId });
    registering = false;
    const resident = built.residentPets.get(petId)!;
    const completed: string[] = [];
    const lifecycle: Array<{ state: string; messageId?: string; sessionId?: string }> = [];
    let dispatchFailed = false;
    resident.resident.dispatch.onDispatchLifecycle(event => {
      lifecycle.push({ state: event.state, messageId: event.origin?.id, sessionId: event.sessionId });
      if (event.state === 'completed') completed.push(event.sessionId ?? '');
      if (event.state === 'failed') dispatchFailed = true;
    });
    const outputs = async () => (await channel.service.readContext(human, ownerId, { limit: 100 })).messages
      .filter(message => message.author.kind === 'pet' && message.author.id === petId);
    const first = (await channel.service.postMessage(human, ownerId, {
      body: 'Look up the synthetic cobalt record using the available read-only tool. Report its units and exact verification receipt.',
    })).message;
    await waitFor(async () => headFailures > 0 || dispatchFailed || ((await outputs()).length >= 1 && completed.length >= 1), timeoutMs, input.signal);
    const firstReply = (await outputs())[0];
    const firstBinding = await channel.service.getSession(ownerId, petId);
    const firstCalls = lookupArgs.length;
    cases.push(caseResult('first-tool-call', {
      realToolExecuted: firstCalls === 1 && lookupArgs[0] === 'cobalt',
      resultReachedPublicReply: !!firstReply && !!receipts[0] && firstReply.body.includes(receipts[0]),
      unitsReachedPublicReply: !!firstReply && /\b7\b/.test(firstReply.body.replace(receipts[0] ?? '', '')),
      sessionRegistered: firstBinding?.registered === true,
      sourceReachedOwnerHead: entries.some(message => message.messageId === first.messageId),
      dispatchCompleted: completed.length === 1 && !dispatchFailed,
      headDecisionSucceeded: headFailures === 0,
      publicReplyDoesNotAutoLink: !!firstReply && firstReply.replyTo === undefined,
    }, { toolCalls: firstCalls, publicReplies: (await outputs()).length, publicReplyAutoLinked: !!firstReply?.replyTo, headFailures }));

    currentCase = 'referenced-follow-up';
    if (!firstReply || !firstBinding || cases[0]!.status !== 'passed') {
      cases.push({ id: currentCase, status: 'blocked', checks: {}, observations: {}, failure: 'prerequisite-failed' });
    } else {
      const followUp = (await channel.service.postMessage(human, ownerId, {
        body: 'For the record in the referenced answer, look it up again using the read-only tool and report its units and the new exact verification receipt.',
        replyTo: firstReply.messageId,
      })).message;
      await waitFor(async () => headFailures > 0 || dispatchFailed || ((await outputs()).length >= 2 && completed.length >= 2), timeoutMs, input.signal);
      const replies = await outputs();
      const secondBinding = await channel.service.getSession(ownerId, petId);
      const snapshot = await resident.sessions.snapshot(firstBinding.sessionId);
      const history = snapshot.session.timeline.filter(entry => entry.type === 'message');
      cases.push(caseResult(currentCase, {
        sameChannelSession: secondBinding?.sessionId === firstBinding.sessionId && completed[1] === firstBinding.sessionId,
        referenceReachedHead: referenced.some(value => value.replyTo === firstReply.messageId && value.matched),
        referenceRetainedInSession: history.some(entry => entry.role === 'user' && entry.text.includes(followUp.messageId) && entry.text.includes(firstReply.messageId)),
        priorAnswerRetained: history.some(entry => entry.role === 'assistant' && entry.text.includes(receipts[0]!)),
        freshReadWithoutReplay: lookupArgs.length - firstCalls === 1 && lookupArgs[1] === 'cobalt',
        freshResultReachedPublicReply: !!receipts[1] && !!replies[1] && replies[1].body.includes(receipts[1]),
        unitsReachedPublicReply: !!replies[1] && /\b7\b/.test(replies[1].body.replace(receipts[1] ?? '', '')),
        dispatchCompleted: completed.length === 2 && !dispatchFailed,
        headDecisionSucceeded: headFailures === 0,
        publicReplyDoesNotAutoLink: !!replies[1] && replies[1].replyTo === undefined,
      }, { toolCalls: lookupArgs.length - firstCalls, publicReplies: replies.length - 1, sameSession: secondBinding?.sessionId === firstBinding.sessionId,
        publicReplyAutoLinked: !!replies[1]?.replyTo, headFailures }));
    }

    currentCase = 'cross-channel-head-isolation';
    const foreignId = (await channel.service.createChannel(human, { title: 'Other synthetic Channel', pets: [] })).channel.channelId;
    const foreign = (await channel.service.postMessage(human, foreignId, { body: 'Synthetic foreign Channel message.' })).message;
    // A self-authored owner event is a FIFO barrier; production Head ignores it before model invocation.
    const barrier = (await channel.service.postMessage({ kind: 'pet', id: petId }, ownerId, { body: 'Synthetic owner delivery barrier.' })).message;
    await waitFor(() => completedEntries.includes(barrier.messageId), timeoutMs, input.signal);
    const foreignEntries = entries.filter(message => message.channelId === foreignId).length;
    cases.push(caseResult(currentCase, {
      foreignEventCommittedAndPublished: published.some(message => message.messageId === foreign.messageId),
      foreignEventNeverEnteredHeadHandler: foreignEntries === 0,
      ownerSubscriptionIsExact: filters.length === 1 &&
        filters[0]?.source === 'channel' && filters[0].topic === ownerId,
      ownerHandlerStillActive: entries.some(message => message.messageId === barrier.messageId),
    }, { foreignHandlerEntries: foreignEntries, foreignPublishedEvents: published.filter(message => message.channelId === foreignId).length }));
    // Exercise the Console's authenticated message entry with synthetic local fixtures.
    const sendMessage = async (body: string, replyTo?: string) => {
      const address = http?.address();
      assert.ok(address);
      const response = await fetch(`http://127.0.0.1:${address.port}/channels/messages`, {
        method: 'POST', headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ channelId: ownerId, body, replyTo }),
      });
      assert.equal(response.status, 201);
      const message = await response.json() as HeadMessage;
      await waitFor(() => headFailures > 0 || dispatchFailed || completedEntries.includes(message.messageId), timeoutMs, input.signal);
      return message;
    };
    if (input.verifyStop) {
      currentCase = 'exact-stop';
      holdLookup = true;
      const old = await sendMessage('Start a fresh synthetic cobalt lookup.');
      await waitFor(() => !!releaseLookup, timeoutMs, input.signal);
      await sendMessage('Do not stop this lookup.', old.messageId);
      const respectedKeepRunning = !heldLookupCancelled && lifecycle.some(event => event.state === 'running' && event.messageId === old.messageId);
      const { dispatch } = resident.resident;
      const send = dispatch.dispatch;
      const commands: Parameters<typeof send>[0][] = [];
      const independent = input.verifyStop !== 'standalone';
      const split = input.verifyStop === 'split';
      let directive: HeadMessage;
      dispatch.dispatch = async command => { commands.push(command); return send(command); };
      try {
        directive = split
          ? await sendMessage('导出退款表。旧的核对停掉。退款表只含四月，不含五月。', old.messageId)
          : await sendMessage(independent ? 'Stop this lookup. Also run a fresh cobalt lookup.' : 'Stop this lookup.');
      } finally {
        dispatch.dispatch = send;
      }
      if (independent) await waitFor(() => headFailures > 0 ||
        lifecycle.some(event => event.state === 'completed' && event.messageId === directive.messageId), timeoutMs, input.signal);
      const oldStop = lifecycle.findIndex(event => event.state === 'interrupted' && event.messageId === old.messageId);
      const newRuns = lifecycle.filter(event => event.state === 'running' && event.messageId === directive.messageId);
      const work = commands[1];
      const envelope = work?.kind === 'work' ? JSON.parse(work.request.split('\n').slice(1, -1).join('\n')) : undefined;
      cases.push(caseResult(currentCase, {
        respectedKeepRunning, originalToolCancelled: heldLookupCancelled && oldStop >= 0,
        commands: isDeepStrictEqual(commands.map(command => command.kind), independent ? ['stop', 'work'] : ['stop']),
        scopedInput: !independent || (envelope?.excerpt === true && work?.kind === 'work' && work.delivery === undefined
          && isDeepStrictEqual(envelope.message, { ...directive,
            body: split ? '导出退款表。\n退款表只含四月，不含五月。' : 'run a fresh cobalt lookup.' })
          && isDeepStrictEqual(envelope.referencedMessage, split ? old : undefined)),
        originalRetained: (await channel.service.getMessage(ownerId, directive.messageId))?.body === directive.body,
        singleExecution: independent ? newRuns.length === 1 && lifecycle.indexOf(newRuns[0]!) > oldStop : newRuns.length === 0,
        headDecisionSucceeded: headFailures === 0,
        sameBoundSession: firstBinding?.sessionId === (await channel.service.getSession(ownerId, petId))?.sessionId,
      }, { newRuns: newRuns.length }));
    }
    if (input.verifyPriority) {
      currentCase = 'priority-work';
      const start = lifecycle.length;
      const calls = lookupArgs.length;
      const post = async (body: string) => (await sendMessage(body)).messageId;
      holdLookup = true;
      const active = await post('查询钴记录，返回核验凭据。');
      await waitFor(() => !!releaseLookup, timeoutMs, input.signal);
      const { dispatch } = resident.resident;
      // Observe every published snapshot during admission, including any intermediate empty or mixed queue.
      const queues: Array<Array<string | undefined>> = [];
      const unsubscribe = dispatch.onQueueChange(({ activeDispatch, entries = [] }) => {
        const ids = [activeDispatch?.origin?.id, ...entries.map(entry => entry.origin?.id)];
        if (!isDeepStrictEqual(queues.at(-1), ids)) queues.push(ids);
      });
      const ordinary = await post('之后再查一次，留作核对。');
      const priority = await post('先做这件，查一份新凭据。');
      const ordinarySuperseded = lifecycle.slice(start).some(event => event.state === 'superseded' && event.messageId === ordinary);
      const latest = await post('请优先重新查询钴记录并报告件数。');
      unsubscribe();
      const held = lifecycle.slice(start);
      const superseded = held.filter(event => event.state === 'superseded').map(event => event.messageId);
      const releasedAt = lifecycle.length;
      releaseLookup?.();
      await waitFor(() => {
        if (headFailures > 0 || dispatchFailed) return true;
        const queue = dispatch.getQueueSnapshot();
        return !queue.activeDispatch && queue.queuedDispatches === 0 &&
          lifecycle.slice(releasedAt).some(event => event.state === 'completed' && event.messageId === latest);
      }, timeoutMs, input.signal);
      const events = lifecycle.slice(start);
      const transcript = (await channel.service.readContext(human, ownerId, { limit: 100 })).messages;
      cases.push(caseResult(currentCase, {
        atomicQueueChanges: isDeepStrictEqual(queues, [[active, ordinary], [active, priority], [active, latest]]),
        admittedWhileRunning: isDeepStrictEqual(held.filter(event => event.state !== 'superseded' && event.state !== 'message')
          .map(event => [event.state, event.messageId]), [
          ['queued', active], ['running', active], ['queued', ordinary], ['queued', priority], ['queued', latest],
        ]),
        supersededWhileRunning: ordinarySuperseded && isDeepStrictEqual(superseded, [ordinary, priority]),
        onlyActiveAndLatestCompleted: isDeepStrictEqual(lifecycle.slice(releasedAt).filter(event => event.state !== 'message')
          .map(event => [event.state, event.messageId]), [['completed', active], ['running', latest], ['completed', latest]]),
        twoLookupsCompleted: lookupArgs.length - calls === 2,
        activeLookupNotCancelled: !heldLookupCancelled,
        sourceMessagesRetained: isDeepStrictEqual(transcript.filter(message => message.author.kind === 'human')
          .slice(-4).map(message => message.messageId), [active, ordinary, priority, latest]),
        sameBoundSession: !!firstBinding && events.every(event => event.sessionId === firstBinding.sessionId),
        headDecisionSucceeded: headFailures === 0,
      }, { toolCalls: lookupArgs.length - calls, superseded: superseded.length, headFailures }));
    }
  } catch (error) {
    if (!cases.some(result => result.id === currentCase)) cases.push({
      id: currentCase, status: 'failed', checks: {}, observations: input.signal?.aborted ? { cancelled: true } : {},
      failure: error instanceof ScenarioTimeout ? 'timeout' : 'scenario-failed',
    });
    for (const id of ['first-tool-call', 'referenced-follow-up', 'cross-channel-head-isolation'] as const) {
      if (!cases.some(result => result.id === id)) cases.push({ id, status: 'blocked', checks: {}, observations: input.signal?.aborted ? { cancelled: true } : {}, failure: 'prerequisite-failed' });
    }
  } finally {
    holdLookup = false;
    releaseLookup?.();
    input.signal?.removeEventListener('abort', cancel);
    let cleanupCompleted = true;
    try { await built?.studio.shutdown(); } catch { cleanupCompleted = false; }
    try { if (workdir) await rm(workdir, { recursive: true, force: true }); } catch { cleanupCompleted = false; }
    if (!cleanupCompleted && cases.length) {
      const result = cases.at(-1)!;
      result.status = 'failed';
      result.failure = 'scenario-failed';
      result.checks.cleanupCompleted = false;
    }
    for (const [index, key] of tracingKeys.entries()) {
      if (tracing[index] === undefined) delete process.env[key];
      else process.env[key] = tracing[index];
    }
  }
  return { trial: input.trial, cases };
}

type WireMessage = { role: string; content?: unknown; name?: string; tool_call_id?: string; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> };
type WireRequest = { model: string; stream?: boolean; response_format?: { type: string }; messages: WireMessage[]; tools?: Array<{ function: { name: string } }> };

function wireText(content: unknown): string {
  return typeof content === 'string' ? content : Array.isArray(content)
    ? content.map(block => block && typeof block === 'object' && 'text' in block ? String(block.text) : '').join('') : '';
}

/** Deterministic OpenAI wire fixture, selected by tool schemas and structured domain data. */
export async function createDeterministicScenarioModel(
  whileRunning: readonly ('ordinary' | 'replace-pending' | 'keep-running' | { stop: true; excerpts?: readonly string[] })[] = [],
): Promise<ScenarioModel & { close(): Promise<void> }> {
  let sequence = 0;
  let supervisorStep = 0;
  let busyDecision = 0;
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += String(chunk); });
    request.on('end', () => {
      try {
        if (request.url !== '/v1/chat/completions') throw new Error('Unsupported fixture endpoint');
        const input = JSON.parse(body) as WireRequest;
        const names = input.tools?.map(entry => entry.function.name) ?? [];
        let content = '';
        let toolCall: { name: string; args: Record<string, unknown> } | undefined;
        let additionalCall: typeof toolCall;
        if (names.some(name => name === 'pet_head_handle_message' || name === 'pet_head_respond')) {
          assert.equal(input.response_format, undefined);
          const stage = headFixtureStage(input);
          const head = JSON.parse(wireText(input.messages.find(message => message.role === 'user')?.content)) as HeadDispatchInput;
          const source = head.activeExecution?.messageId;
          const action = stage === 'dispatch' && source ? whileRunning[busyDecision++] : undefined;
          if (typeof action === 'object' && action.stop) {
            assert.ok(names.includes('pet_head_stop_work') && source);
            toolCall = { name: 'pet_head_stop_work', args: { sourceMessageId: source } };
            if (action.excerpts) additionalCall = {
              name: 'pet_head_submit_work', args: { excerpts: action.excerpts },
            };
            supervisorStep = 0; // the cancelled lookup never reaches review_current
          } else if (stage === 'relevance') toolCall = headRouteFixture(true);
          else if (action === 'keep-running') toolCall = { name: 'pet_head_respond', args: { reply: null } };
          else toolCall = { name: 'pet_head_submit_work', args: action === 'replace-pending' ? { replacePending: true } : {} };
        } else if (names.includes('plan_request')) {
          toolCall = { name: 'plan_request', args: { goal: 'Read the synthetic cobalt record and report its units and exact verification receipt.' } };
        } else if (names.includes('synthetic_lookup')) {
          const lookupIds = new Set(input.messages.flatMap(message => message.tool_calls ?? [])
            .filter(call => call.function.name === 'synthetic_lookup').map(call => call.id));
          const lookupResult = [...input.messages].reverse().find(message => message.role === 'tool' && !!message.tool_call_id && lookupIds.has(message.tool_call_id));
          if (!lookupResult) toolCall = { name: 'synthetic_lookup', args: { recordId: 'cobalt' } };
          else content = wireText(lookupResult.content);
        } else if (names.includes('submit_work') || names.includes('review_current') || names.includes('delegate_capability')) {
          const step = supervisorStep++ % 4;
          const item = { capability: 'general', objective: 'Read the synthetic cobalt record.' };
          if (step === 0) toolCall = { name: 'submit_work', args: { source: 'plan', tasks: [item] } };
          else if (step === 1) {
            const submitted = [...input.messages].reverse().find(message => message.role === 'tool' && input.messages.some(request =>
              request.tool_calls?.some(call => call.id === message.tool_call_id && call.function.name === 'submit_work')));
            if (!submitted) throw new Error('Expected a submit_work confirmation before delegation.');
            const { plan } = JSON.parse(wireText(submitted.content));
            toolCall = { name: 'delegate_capability', args: currentPlanWorkForFixture(plan,
              'Read the synthetic cobalt record with synthetic_lookup and report units and the exact receipt.') };
          } else if (step === 2) toolCall = { name: 'review_current', args: { completed: true, reason: 'The read-only lookup returned a synthetic record.' } };
          else {
            const delivery = [...input.messages].reverse().find(message => message.role === 'tool' && input.messages.some(item => item.tool_calls?.some(call => call.id === message.tool_call_id && call.function.name === 'delegate_capability')));
            content = delivery ? wireText(delivery.content) : 'Synthetic record read.';
          }
        } else throw new Error('Unknown fixture tool schema');
        const id = `scenario-call-${++sequence}`;
        const message = { role: 'assistant', content,
          ...(toolCall ? { tool_calls: [toolCall, ...(additionalCall ? [additionalCall] : [])].map((call, index) => ({
            id: id + '-' + index, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) },
          })) } : {}),
        };
        const finish = toolCall ? 'tool_calls' : 'stop';
        if (input.stream) {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          const delta = { ...message, ...(toolCall ? { tool_calls: message.tool_calls!.map((call, index) => ({ index, ...call })) } : {}) };
          response.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
          response.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`);
          response.end('data: [DONE]\n\n');
        } else {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ id, object: 'chat.completion', created: 1, model: input.model, choices: [{ index: 0, message, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
        }
      } catch {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Deterministic scenario request rejected.' } }));
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Scenario fixture failed to listen.');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, model: 'scenario-fixture', apiKey: 'scenario-only',
    close: () => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }),
  };
}
