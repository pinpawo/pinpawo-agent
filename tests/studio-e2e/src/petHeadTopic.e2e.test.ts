import { headActionCalls, headRouteFixture } from './scenarios/headFixtureStage';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AIMessage } from '@langchain/core/messages';
import { defineInstructionDocument, GENERAL_CAPABILITY_NAME } from '@pinpawo/pet-agent';
import { buildHostRuntimeConfig, FileSaver } from 'pinpawo/host-runtime';
import { type PetDispatchExecution, type PetWorkDispatch } from '../../../packages/studio/src/dispatch/contracts';
import { buildStudio } from '../../../packages/studio/src/host/buildStudio';
import { resolveStudio } from '../../../packages/studio/src/host/studioConfig';
import type { HeadDispatchInput, HeadMessage } from '../../../packages/studio/src/host/petHead';
import type { StudioEventSubscriptionFilter, StudioModelEndpoint, StudioPlugin } from '../../../packages/studio/src/studioContract';
import { createChannelPlugin } from '../../../plugins/channel/src/channelPlugin';
import { createTestModelProfiles } from '../../../services/host/src/testing/modelProfiles';
import { DispatchExecutionProjection } from '../../../packages/studio/src/dispatch/dispatchExecution';
import { DispatchQueue } from '../../../packages/studio/src/dispatch/dispatchQueue';
import { ResidentPetCoordinator } from '../../../services/host/src/host/residentPetCoordinator';
import { HostToolkitInventoryStore } from '../../../services/host/src/toolkits/toolkitInventory';

const human = { kind: 'human' as const, id: 'local' };

async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for the owner Head.');
}

test('production Head stays scoped to its Channel, samples only live runs, and submits new work through ordinary Dispatch', async t => {
  const workdir = await mkdtemp(path.join(tmpdir(), 'head-topic-e2e-'));
  const channel = createChannelPlugin({ httpRoute: false });
  const decisions: Record<string, string[]> = { alpha: [], beta: [] };
  const deliveries: Record<string, string[]> = { alpha: [], beta: [] };
  const published: Array<{ topic: string | undefined; message: HeadMessage }> = [];
  const startA = 'Start work A.';
  const direct = '[@alpha](participant:pet:alpha) Are you the analyst?';
  const progress = '[@alpha](participant:pet:alpha) How is A going?';
  const mixed = '[@alpha](participant:pet:alpha) How is A going? If A has failed, investigate B.';
  const becameBusy = '[@alpha](participant:pet:alpha) Start independent work while the slot changes.';
  const alreadyBusy = '[@alpha](participant:pet:alpha) How did A go? Also verify the inventory file.';
  const expires = '[@alpha](participant:pet:alpha) How is A going? Also start a new task whose admission will time out.';
  const afterStop = '[@alpha](participant:pet:alpha) Run a separate inventory check.';
  const independent = [becameBusy, alreadyBusy, expires, afterStop];
  let duringDecision: (() => void) | undefined;
  const endedReply = 'The execution for A ended.';
  const finalA = 'This is A’s official result.';
  const canonicalDecisions: HeadDispatchInput[] = [];
  const invalid = '[@alpha](participant:pet:alpha) Invalid Head decision.';
  const held = '[@alpha](participant:pet:alpha) Hold Head judgment through close.';
  const factoryCalls: number[] = [];
  const decisionClients: Array<{ body: string; client: number }> = [];
  let resolutionCount = 0;
  let heldSignal: AbortSignal | undefined;
  let releaseHeld!: () => void;
  const holdJudgment = new Promise<void>(resolve => { releaseHeld = resolve; });
  type Messages = Array<[string, string]>;
  const createModel = () => {
    const client = factoryCalls.length;
    factoryCalls.push(client);
    return {
      bindTools: (tools: Array<{ name: string }>, { tool_choice }: { tool_choice: string }) => {
        const names = tools.map(t => t.name);
        const relevance = names.includes('pet_head_ignore');
        const canRead = names.includes('pet_head_read_session');
        assert.equal(tool_choice, 'auto');
        return {
          invoke: async (messages: Messages, { signal }: { signal: AbortSignal }) => {
            const input = JSON.parse(messages[1]![1]) as HeadDispatchInput;
            const { pet, message, addressed } = input;
            const canStop = message.author.kind === 'human' && !!input.activeExecution;
            assert.deepEqual(names, relevance ? ['pet_head_ignore', 'pet_head_handle_message']
              : [...(canRead ? ['pet_head_read_session'] : []), 'pet_head_submit_work', ...(canStop ? ['pet_head_stop_work'] : []), 'pet_head_respond']);
            if (canRead && [progress, mixed, expires].includes(message.body)) {
              assert.equal(input.session, undefined);
              return new AIMessage({ content: '', tool_calls: [{ name: 'pet_head_read_session', args: {}, id: 'head-read' }] });
            }
            if (relevance || addressed) decisions[pet.petId]!.push(message.body);
            decisionClients.push({ body: message.body, client });
            if (addressed) canonicalDecisions.push(input);
            if (message.body === held) { heldSignal = signal; await holdJudgment; }
            if (!relevance && message.body === becameBusy) duringDecision?.();
            const dispatch = [startA, held, ...independent].includes(message.body);
            const source = message.replyTo ?? input.activeSource?.messageId;
            const statusReply = source && input.activeExecution?.messageId === source ? 'A is still running.'
              : input.recent?.some(item => item.messageId === source && item.status === 'completed') ? endedReply
              : input.pendingInputs?.some(item => item.messageId === source) ? 'This input has not started and can be replaced.'
              : 'I cannot verify the current status.';
            const reply = message.body === direct ? 'Yes, I am.' :
              [progress, mixed, expires, alreadyBusy].includes(message.body) ? statusReply :
              message.body === held ? 'This reply is too late.' : independent.includes(message.body) ? 'I see the request.' : '';
            if (relevance) {
              const route = headRouteFixture([startA, mixed, held, progress, direct].includes(message.body));
              return new AIMessage({ content: '', tool_calls: [{ ...route, id: 'head-route' }] });
            }
            const calls = message.body === invalid
              ? [{ name: 'pet_head_submit_work', args: { unexpected: 'upstream details should not be published' }, id: 'invalid' }]
              : headActionCalls(dispatch, reply || null);
            return new AIMessage({ content: '', tool_calls: calls });
          },
        };
      },
      invoke: async () => assert.fail('No second-stage composition call.'),
    } as unknown as ReturnType<NonNullable<StudioModelEndpoint['createChatModel']>>;
  };
  const scriptedModels: StudioPlugin = {
    name: 'scripted-head-models', toolkits: [],
    start: context => {
      // Replace only the model transport; buildStudio still owns Head assembly.
      context.models.resolve = () => {
        resolutionCount++;
        return {
          profileId: 'test', baseUrl: 'https://models.example.test/v1', apiKey: 'test-key', model: 'scripted',
          structuredOutputMethod: 'jsonMode', createChatModel: createModel,
        };
      };
    },
  };
  let result: Awaited<ReturnType<typeof buildStudio>> | undefined;
  try {
    result = await buildStudio({
      configuration: {
        workdir,
        studioConfigPath: path.join(workdir, '.pinpawo', 'studio.json'),
        petsDir: path.join(workdir, '.pinpawo', 'pets'),
        resolved: resolveStudio({
          studioId: 'head-topic', definitions: ['worker'], storage: { kind: 'sqlite', path: ':memory:' },
        }, [{ definitionId: 'worker', name: 'Worker' }]),
        plugins: [channel, scriptedModels],
      },
      modelProfiles: createTestModelProfiles(),
      hostCapabilities: [{
        name: GENERAL_CAPABILITY_NAME, description: 'Test baseline.', uses: [],
        instructions: defineInstructionDocument({ content: '# General' }),
      }],
      petCapabilities: new Map(),
      toolkitInventory: new HostToolkitInventoryStore(),
      checkpoint: new FileSaver(path.join(workdir, 'checkpoints.json')),
      runtimeConfig: buildHostRuntimeConfig(workdir),
      toolAuthorizationMode: 'require_authorization',
      autoAuthorizationSafetyLevel: 'strict',
    });
    const studio = result.studio;
    const subscribe = studio.subscribe;
    let subscribingPet = '';
    const registrations: Array<{ petId: string; filter: StudioEventSubscriptionFilter | undefined }> = [];
    const detachments: Array<typeof registrations[number]> = [];
    const handled: string[] = [];
    const headFailures = new Map<string, string>();
    studio.subscribe = (handler, filter) => {
      const petId = subscribingPet;
      const registration = { petId, filter };
      registrations.push(registration);
      // Count before bindPetHeadChannel can inspect the payload or ignore it.
      // A broadcast subscription with a consumer-side Channel check fails here.
      const detach = subscribe(async event => {
        const message = event.source === 'channel' && event.type === 'channel.message.created'
          ? event.payload as HeadMessage : undefined;
        if (message) deliveries[petId]!.push(message.body);
        try { await handler(event); }
        catch (error) {
          if (message) headFailures.set(message.messageId, String(error));
          throw error;
        }
        finally { if (message) handled.push(message.messageId); }
      }, filter);
      return () => {
        if (petId === 'alpha' && heldSignal) assert.equal(heldSignal.aborted, true, 'Pet aborts before Head unsubscribe');
        detachments.push(registration);
        detach();
      };
    };
    subscribe(event => {
      if (event.source === 'channel' && event.type === 'channel.message.created') {
        published.push({ topic: event.topic, message: event.payload as HeadMessage });
      }
    });
    const owners: Record<string, string> = {};
    for (const petId of ['alpha', 'beta']) {
      const { channel: { channelId } } = await channel.service.createChannel(human, { title: petId, pets: [] });
      owners[petId] = channelId;
      subscribingPet = petId;
      await studio.pets.create({ petId, definitionId: 'worker', name: petId, channelId });
    }
    assert.equal(registrations.length, 2);
    assert.equal(resolutionCount, 0, 'subscription must not resolve or instantiate an LLM');
    assert.deepEqual(factoryCalls, []);
    for (const petId of ['alpha', 'beta']) {
      assert.deepEqual(registrations.filter(r => r.petId === petId).map(r => r.filter)
        .sort((a, b) => a!.source.localeCompare(b!.source)), [
        { source: 'channel', topic: owners[petId] },
      ]);
    }
    const { channel: { channelId: emptyChannelId } } = await channel.service.createChannel(human, { title: 'No Pets', pets: [] });
    await channel.service.postMessage(human, owners.alpha!, { body: 'alpha first' });
    await waitFor(() => decisions.alpha!.includes('alpha first'));
    await channel.service.postMessage(human, emptyChannelId, { body: 'no owner here' });
    await channel.service.postMessage(human, owners.beta!, { body: 'beta only' });
    await channel.service.postMessage(human, owners.alpha!, { body: 'alpha second' });
    await waitFor(() => decisions.beta!.includes('beta only') && decisions.alpha!.includes('alpha second'));

    assert.deepEqual(deliveries, { alpha: ['alpha first', 'alpha second'], beta: ['beta only'] },
      'another Channel never enters the Head subscriber wrapper, including Channels with no live Pet');
    assert.deepEqual(decisions, deliveries, 'owner messages continue through the production Head');
    assert.deepEqual(published.map(({ topic, message }) => ({ topic, channelId: message.channelId, body: message.body })), [
      { topic: owners.alpha, channelId: owners.alpha, body: 'alpha first' },
      { topic: emptyChannelId, channelId: emptyChannelId, body: 'no owner here' },
      { topic: owners.beta, channelId: owners.beta, body: 'beta only' },
      { topic: owners.alpha, channelId: owners.alpha, body: 'alpha second' },
    ], 'the real Channel producer labels committed messages and global observers receive each once');

    const ownerChannelId = owners.alpha!;
    const resident = result.residentPets.get('alpha')!;
    const otherDispatch = result.residentPets.get('beta')!.resident.dispatch;
    let otherExecutionReads = 0;
    otherDispatch.readExecution = () => { otherExecutionReads++; return { queued: [], recent: [] }; };
    const admissions: PetWorkDispatch[] = [];
    const sessionReads: string[] = [];
    let activeDispatch: PetDispatchExecution['active'];
    let sessionUnavailable = false;
    let recent: PetDispatchExecution['recent'] = [];
    resident.resident.dispatch.dispatch = async request => { assert.ok(request.kind === 'work'); admissions.push(request); };
    const recordedPublicTask = 'Verify public reference:  https://example.com/';
    resident.resident.dispatch.readExecution = target => {
      assert.equal(target.scope.id, ownerChannelId);
      if (activeDispatch) assert.equal(target.sessionId, activeDispatch.sessionId);
      return { ...(activeDispatch ? { active: activeDispatch } : {}), queued: [], recent };
    };
    resident.sessions.snapshot = async (sessionId, options) => {
      sessionReads.push(sessionId);
      assert.deepEqual(options, { timelineLimit: 0 });
      if (sessionUnavailable) throw new Error('Session unavailable');
      return { version: 5, session: { sessionId, kind: 'chat',
        activeRun: { requestId: 'opaque-live-request', state: 'running', activity: 'thinking' },
        pendingInterrupt: null,
        timeline: [{ type: 'message', id: 'internal', role: 'assistant', text: 'internal transcript', status: 'completed' }],
        currentPlan: { items: [
          { id: 'one', capability: 'internal', task: 'Gather inputs.', status: 'completed' },
          { id: 'two', capability: 'internal', task: 'Check the report.', status: 'active' },
          { id: 'three', capability: 'internal', task: 'Verify the figures.', status: 'pending' },
          { id: 'four', capability: 'internal', task: recordedPublicTask, status: 'pending' },
        ] },
      } };
    };
    const post = async (body: string, replyTo?: string) => (await channel.service.postMessage(human, ownerChannelId, { body, ...(replyTo ? { replyTo } : {}) })).message;
    const replyFor = (id: string) => published.find(item => item.message.replyTo === id)?.message;

    const directQuestion = await post(direct);
    await waitFor(() => !!replyFor(directQuestion.messageId));
    assert.equal(replyFor(directQuestion.messageId)?.body, 'Yes, I am.');
    assert.equal(admissions.length, 0);
    assert.equal(sessionReads.length, 0);
    const sourceA = await post(startA);
    const hasBoundSession = async () => !!(await channel.service.getSession(ownerChannelId, 'alpha'))?.registered;
    await waitFor(() => admissions.length === 1);
    for (let attempts = 0; !(await hasBoundSession()); attempts++) {
      assert.ok(attempts < 100);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(sessionReads.length, 0, 'idle dispatch does not read Session content');
    const a = admissions[0]!;
    assert.equal(a.delivery, 'idle-only', 'first binding still uses its original admission policy');
    assert.equal(a.origin?.id, sourceA.messageId);
    assert.ok(a.dispatchId && a.session && a.scope && a.origin);
    activeDispatch = { dispatchId: a.dispatchId, requestId: 'opaque-live-request', sessionId: a.session.id, scope: a.scope, origin: a.origin, enqueuedAt: new Date().toISOString() };
    const lifecycle = (type: string, extra: object = {}) => studio.notify({
      source: 'resident-pet', topic: 'alpha', type: `dispatch.${type}`, occurredAt: new Date().toISOString(),
      payload: { invocationId: a.dispatchId, petId: 'alpha', sessionId: a.session!.id, scope: a.scope,
        requestId: 'opaque-live-request', origin: a.origin, ...extra },
    });
    lifecycle('running');
    await assert.rejects(channel.head.readMessage(owners.beta!, 'alpha', sourceA.messageId), {
      message: `pet:alpha is not a member of Channel "${owners.beta}".`,
    });
    assert.equal(await channel.head.readMessage(ownerChannelId, 'alpha', '00000000-0000-0000-0000-000000000000'), undefined);
    assert.equal(sessionReads.length, 0);
    const elsewhere = await post('Unrelated request for another Pet.');
    const directWhileBusy = await post(direct);
    await waitFor(() => handled.includes(elsewhere.messageId) && !!replyFor(directWhileBusy.messageId));
    assert.equal(replyFor(elsewhere.messageId), undefined, 'declining a message is silent even while A is active');
    assert.equal(replyFor(directWhileBusy.messageId)?.body, 'Yes, I am.');
    assert.equal(sessionReads.length, 0, 'direct answers and unrelated text do not read Session progress');
    assert.equal(admissions.length, 1);
    const check = await post(progress, sourceA.messageId);
    await waitFor(() => !!replyFor(check.messageId));
    assert.equal(replyFor(check.messageId)?.body, 'A is still running.');
    assert.deepEqual(sessionReads, [a.session.id], 'the progress-only turn reads exact busy A only once');
    assert.equal(admissions.length, 1, 'progress-only turns never dispatch');
    const both = await post(mixed, sourceA.messageId);
    await waitFor(() => admissions.length === 1 && !!replyFor(both.messageId));
    assert.equal(replyFor(both.messageId)?.body, 'A is still running.');
    assert.deepEqual(sessionReads, [a.session.id, a.session.id], 'mixed asks still sample only A once each');
    assert.deepEqual(canonicalDecisions.map(input => input.message.messageId), [directQuestion, directWhileBusy, check, both].map(message => message.messageId));
    assert.equal(resolutionCount, 2, 'each active Head resolves only one client');
    assert.equal(factoryCalls.length, 2);
    const alphaClient = decisionClients.find(turn => turn.body === startA)!.client;
    assert.deepEqual(canonicalDecisions.slice(1).map(input => input.activeExecution),
      [directWhileBusy, check, both].map(() => ({ messageId: sourceA.messageId })));
    assert.equal(canonicalDecisions[1]?.session, undefined);
    assert.deepEqual(canonicalDecisions.slice(2).map(input => input.session), [check, both].map(() => ({
      messageId: sourceA.messageId, activeRunState: 'running', activity: 'thinking',
    })));
    for (const input of canonicalDecisions.slice(1)) {
      assert.doesNotMatch(JSON.stringify(input), /dispatchId|sessionId|queuedDispatches|opaque-live-request|internal transcript|Gather inputs|Verify public reference/);
    }
    assert.equal(otherExecutionReads, 0, 'alpha Head samples only its own dispatch port');
    assert.equal(admissions.length, 1, 'a request conditional on unknown progress cannot admit new work');
    assert.equal(activeDispatch.dispatchId, a.dispatchId);
    for (let i = 0; i < 11; i++) {
      const noise = await post(`unrelated note ${i}`);
      await waitFor(() => handled.includes(noise.messageId));
    }
    const oldSourceCheck = await post(progress);
    await waitFor(() => !!replyFor(oldSourceCheck.messageId));
    const oldSourceInput = canonicalDecisions.at(-1)!;
    assert.equal(replyFor(oldSourceCheck.messageId)?.body, 'A is still running.');
    assert.equal(oldSourceInput.context.messages.length, 10);
    assert.ok(!oldSourceInput.context.messages.some(item => item.messageId === sourceA.messageId));
    assert.equal(oldSourceInput.activeSource?.messageId, sourceA.messageId);
    const activeA = activeDispatch;
    sessionUnavailable = true;
    const didNotRead = await post(progress, sourceA.messageId);
    await waitFor(() => !!replyFor(didNotRead.messageId));
    assert.equal(replyFor(didNotRead.messageId)?.body, 'A is still running.');
    assert.equal(sessionReads.length, 4);
    assert.deepEqual(canonicalDecisions.at(-1)!.activeExecution, { messageId: sourceA.messageId });
    assert.equal(canonicalDecisions.at(-1)!.session, null);
    assert.equal(admissions.length, 1);

    sessionUnavailable = false;
    activeDispatch = undefined;
    const beforeOfficial = decisions.alpha!.length;
    lifecycle('message', { message: { type: 'message.completed', messageId: 'public-a', role: 'assistant', text: finalA } });
    lifecycle('completed', { reply: finalA });
    recent = [{ dispatchId: a.dispatchId, origin: a.origin, state: 'completed' }];
    await waitFor(() => published.some(({ message }) => message.externalRef === 'public-a'));
    const fence = (await post('alpha fence')).body;
    await waitFor(() => decisions.alpha!.includes(fence));
    assert.equal(decisions.alpha!.length, beforeOfficial + 1, 'resident events or own output must not start another judgment');
    assert.equal(published.filter(({ message }) => message.body === finalA).length, 1, 'official result uses only the existing Channel bridge');
    assert.equal(admissions.length, 1);
    const completedCheck = await post(progress, sourceA.messageId);
    await waitFor(() => !!replyFor(completedCheck.messageId));
    assert.equal(replyFor(completedCheck.messageId)?.body, endedReply);
    assert.deepEqual(canonicalDecisions.at(-1)!.recent, [{ messageId: sourceA.messageId, status: 'completed' }]);

    // Real Host coordinator, scripted model, and controlled execution settlement.
    const gate = new ResidentPetCoordinator({ readSettledState: () => 'open' });
    const coordinator = new DispatchQueue(gate);
    const projection = new DispatchExecutionProjection();
    let releaseA!: () => void;
    const heldA = new Promise<void>(resolve => { releaseA = resolve; });
    const seen: PetWorkDispatch[] = [];
    const started: string[] = [];
    const realExecution = resident.resident.dispatch.readExecution;
    const realDispatch = resident.resident.dispatch.dispatch;
    resident.resident.dispatch.readExecution = target => ({ ...projection.read(target, coordinator.getQueueSnapshot()), recent });
    resident.resident.dispatch.dispatch = async request => {
      assert.ok(request.kind === 'work');
      seen.push(request);
      let wait;
      while ((wait = gate.workWriteBarrier(request.signal))) await wait;
      coordinator.submit({
        dispatchId: request.dispatchId!, origin: request.origin, scope: request.scope,
        sessionId: request.session?.id, enqueuedAt: new Date().toISOString(),
      }, { run: async () => { started.push(request.origin!.id); } });
    };
    const timeout = new AbortController();
    const normalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const clock = t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 30_000 ? timeout.signal : normalTimeout(ms));
    try {
      const blocker = { ...activeA, dispatchId: 'controlled-blocker', origin: undefined };
      duringDecision = () => {
        coordinator.submit(blocker, { run: async () => { await heldA; }, stop: () => true });
        assert.equal(coordinator.getQueueSnapshot().activeDispatch?.dispatchId, blocker.dispatchId);
      };
      const raceTask = await post(becameBusy);
      await waitFor(() => !!replyFor(raceTask.messageId));
      assert.equal(seen[0]?.origin?.id, raceTask.messageId);
      assert.equal(seen[0]?.session?.id, a.session.id);
      assert.equal(seen[0]?.delivery, undefined);
      assert.equal(coordinator.getQueueSnapshot().queuedDispatches, 1, 'Host queues new work if the slot became busy');
      assert.deepEqual(started, []);

      const queueCheck = await post(progress, raceTask.messageId);
      await waitFor(() => !!replyFor(queueCheck.messageId));
      assert.equal(replyFor(queueCheck.messageId)?.body, 'This input has not started and can be replaced.');
      const observation = canonicalDecisions.at(-1)!;
      assert.deepEqual(observation.pendingInputs, [{ messageId: raceTask.messageId }]);
      assert.equal(observation.activeExecution, undefined);
      assert.equal('tasks' in observation, false);
      const readsBeforeNewWork = sessionReads.length;
      const busyTask = await post(alreadyBusy, sourceA.messageId);
      await waitFor(() => !!replyFor(busyTask.messageId));
      assert.equal(replyFor(busyTask.messageId)?.body, endedReply);
      assert.equal(seen[1]?.origin?.id, busyTask.messageId);
      assert.equal(seen[1]?.session?.id, a.session.id);
      assert.equal(sessionReads.length, readsBeforeNewWork, 'independent new work needs no Session sample');
      assert.equal(coordinator.getQueueSnapshot().queuedDispatches, 2);

      assert.equal(coordinator.stop(blocker.dispatchId), true);
      const timedOut = await post(expires, sourceA.messageId);
      await waitFor(() => seen.length === 3);
      assert.equal(seen[2]?.delivery, undefined);
      assert.equal(replyFor(timedOut.messageId), undefined);
      timeout.abort(new DOMException('Controlled timeout', 'TimeoutError'));
      await waitFor(() => handled.includes(timedOut.messageId));
      assert.match(headFailures.get(timedOut.messageId) ?? '', /dispatch timed out/);
      assert.equal(replyFor(timedOut.messageId)?.body, endedReply + '\n\n提交超时，未能确认新请求已提交。');
      clock.mock.restore();

      const waiting = await post(afterStop);
      await waitFor(() => seen.length === 4);
      assert.equal(seen[3]?.session?.id, a.session.id);
      assert.equal(seen[3]?.delivery, undefined);
      assert.equal(replyFor(waiting.messageId), undefined, 'no acknowledgement while Stop is unsettled');
      assert.equal(coordinator.getQueueSnapshot().queuedDispatches, 2, 'Host has not admitted the waiting writer');
      releaseA();
      await waitFor(() => started.length === 3 && !!replyFor(waiting.messageId));
      assert.deepEqual(started, [raceTask.messageId, busyTask.messageId, waiting.messageId], 'only admitted independent inputs run');
    } finally {
      clock.mock.restore();
      releaseA();
      await gate.close();
      resident.resident.dispatch.readExecution = realExecution;
      resident.resident.dispatch.dispatch = realDispatch;
    }

    const oldRegistrations = registrations.filter(entry => entry.petId === 'alpha');
    const realClose = resident.close.bind(resident);
    let closed = false;
    resident.close = async () => {
      assert.equal(detachments.length, 1, 'the owned topic detaches exactly once');
      assert.deepEqual(new Set(detachments), new Set(oldRegistrations), 'the alpha topic detaches before its runtime stops; beta stays active');
      assert.equal(heldSignal?.aborted, true);
      await realClose();
      closed = true;
    };
    activeDispatch = undefined;
    const late = await post(held);
    await waitFor(() => heldSignal !== undefined);
    await post('queued before alpha closes');
    await studio.pets.closeInstance('alpha', { confirmStop: true });
    assert.equal(closed, true);
    await post('sent while alpha is closed');
    const betaAlive = (await channel.service.postMessage(human, owners.beta!, { body: 'beta remains online' })).message;
    await waitFor(() => handled.includes(betaAlive.messageId));
    subscribingPet = 'alpha';
    await studio.pets.reopenInstance('alpha');
    assert.equal(factoryCalls.length, 2, 'reopening still defers client construction');
    // If the old Head incorrectly dispatches into the new activation, capture
    // it locally rather than allowing the resident to call a real endpoint.
    result.residentPets.get('alpha')!.resident.dispatch.dispatch = async request => { assert.ok(request.kind === 'work'); admissions.push(request); };
    const newRegistrations = registrations.filter(entry => entry.petId === 'alpha').slice(1);
    assert.equal(newRegistrations.length, 1, 'reopening establishes just one fresh subscription');
    assert.deepEqual(newRegistrations.map(entry => entry.filter).sort((a, b) => a!.source.localeCompare(b!.source)), [
      { source: 'channel', topic: ownerChannelId },
    ]);
    const testReopened = await post('alpha receives live traffic after reopen');
    await waitFor(() => handled.includes(testReopened.messageId));
    assert.equal(factoryCalls.length, 3);
    assert.equal(resolutionCount, 3);
    assert.notEqual(decisionClients.at(-1)?.client, alphaClient, 'a new activation builds its own client');
    releaseHeld();
    await waitFor(() => handled.includes(late.messageId));
    assert.equal(admissions.length, 1, 'the canceled decision never dispatches');
    assert.equal(replyFor(late.messageId), undefined, 'the canceled decision never publishes');
    const failed = await post(invalid);
    await waitFor(() => handled.includes(failed.messageId) && !!replyFor(failed.messageId));
    assert.match(headFailures.get(failed.messageId) ?? '', /Invalid Pet Head dispatch judgment/);
    assert.equal(admissions.length, 1, 'an invalid call never starts or queues work');
    const failureNotices = (await channel.service.readContext(human, ownerChannelId, { limit: 100 })).messages
      .filter(item => item.author.kind === 'pet' && item.replyTo === failed.messageId);
    assert.deepEqual(failureNotices.map(item => ({ body: item.body, externalRef: item.externalRef })),
      [{ body: '这条消息处理失败，未提交执行。', externalRef: `head-reply:${failed.messageId}` }]);
    for (const offline of ['queued before alpha closes', 'sent while alpha is closed']) {
      assert.ok(!decisions.alpha!.includes(offline), 'no replay into the reopened Head');
      assert.ok(!deliveries.alpha!.includes(offline), 'closed subscription does not receive offline input');
    }
  } finally {
    releaseHeld();
    await result?.studio.shutdown();
    await rm(workdir, { recursive: true, force: true });
  }
});
