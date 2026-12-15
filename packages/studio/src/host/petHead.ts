import { addAbortListener } from 'node:events';
import { type AIMessage } from '@langchain/core/messages';
import { ToolInputParsingException } from '@langchain/core/tools';
import { Annotation, Command, END, START, StateGraph, type LangGraphRunnableConfig } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import type { Deliverable } from '@pinpawo/agent-contracts';
import type { PendingInterruptProjection } from '@pinpawo/agent-session';
import type { PetDispatchExecution, PetDispatchPort } from '../dispatch/contracts';
import type { PetSessionPort } from 'pinpawo/host-runtime';
import type { Studio, StudioModelEndpoint } from '../studioContract';
import { petTimelineText } from '../petTimelineText';
import type { StudioPetRegistration } from '../types';
import { createHeadModel, createHeadRouteTools, HeadDecisionFailure, parseHeadCalls, type HeadRelevanceDiagnostic, type HeadStopIntent } from './petHeadModel';

/** The committed Timeline message as seen by a Pet. */
export type HeadMessage = {
  sequence: number;
  messageId: string;
  channelId: string;
  author: { kind: 'human' | 'pet'; id: string };
  occurredAt: string;
  body: string;
  summary?: string;
  replyTo?: string;
  mentions: Array<{ participantId: string; label?: string }>;
  deliverables?: Deliverable[];
  externalRef?: string;
};
export type HeadContext = {
  messages: HeadMessage[];
  channel?: { title: string; description?: string; prompt?: string };
  members?: Array<{ kind: 'human' | 'pet'; id: string; participantId: string; label?: string }>;
  referencedMessage?: HeadMessage;
  [key: string]: unknown;
};
export type { HeadResponse } from './petHeadModel';

export type HeadInput = { pet: StudioPetRegistration; description?: string; message: HeadMessage; context: HeadContext; addressed?: boolean };
export type HeadStopTarget = { sessionId: string; dispatchId: string; sourceMessageId?: string };
type ActiveExecution = NonNullable<PetDispatchExecution['active']>;
type HeadFact = { messageId?: string; kind?: 'review-answer' };
type ReadSession = (sessionId: string) => Promise<Awaited<ReturnType<PetSessionPort['snapshot']>> | undefined>;
type HeadSession = {
  messageId: string;
  activeRunState: 'running' | 'interrupting';
  activity?: 'thinking' | 'using_tool' | 'streaming';
};
export type HeadDispatchInput = HeadInput & {
  activeExecution?: HeadFact;
  pendingInputs?: Array<{ messageId: string }>;
  recent?: Array<HeadFact & { status: PetDispatchExecution['recent'][number]['state'] }>;
  activeSource?: HeadMessage;
  session?: HeadSession | null;
  canReadSession?: boolean;
  canStop?: boolean;
};

function sourceId({ origin, sourceMessageId }: Pick<ActiveExecution, 'origin' | 'sourceMessageId'>) {
  return sourceMessageId ?? (origin?.namespace === 'channel' ? origin.id : undefined);
}

function fact(item: Pick<ActiveExecution, 'origin' | 'sourceMessageId' | 'resumesDispatchId'>): HeadFact {
  return { messageId: sourceId(item), ...(item.resumesDispatchId ? { kind: 'review-answer' } : {}) };
}

async function readSessionFacts(read: ReadSession, active: ActiveExecution, signal: AbortSignal): Promise<HeadSession | undefined> {
  const { sessionId, requestId } = active;
  const messageId = sourceId(active);
  if (!sessionId || !requestId || !messageId) return;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
  let listener: Disposable | undefined;
  try {
    const result = await Promise.race([
      new Promise<undefined>(resolve => { listener = addAbortListener(deadline, () => resolve(undefined)); }),
      read(sessionId),
    ]);
    const session = result?.session;
    const run = session?.activeRun;
    if (deadline.aborted || session?.sessionId !== sessionId || run?.requestId !== requestId) return;
    // currentPlan can survive a run boundary and carries no owning request ID.
    return { messageId, activeRunState: run.state, ...(run.state === 'running' ? { activity: run.activity } : {}) };
  } catch {
    // A missing Session sample does not change Dispatch facts or admission.
  } finally {
    listener?.[Symbol.dispose]();
  }
}

/** Mentions are server-resolved participant IDs on this committed message, not labels or quoted/history text. */
export function isHeadAddressed(input: Pick<HeadInput, 'pet' | 'context' | 'message'>): boolean {
  const member = input.context.members?.find(item => item.kind === 'pet' && item.id === input.pet.petId);
  return !!member && input.message.mentions.some(item => item.participantId === member.participantId);
}

export type HeadReplyOptions = {
  preventPetMentions?: boolean;
  pendingReview?: { sessionId: string; interruptId: string };
  reviewWait?: { dispatchId: string; pendingInterrupt: PendingInterruptProjection };
};

/** Only the authenticated reply and the two eligible choices cross into the model. */
export type BoundHeadReview = {
  body: string;
  optionIds: ['approve', 'reject'];
  submit(selectedOptionId: 'approve' | 'reject'): Promise<void>;
};

/** The Head's narrow view of its owner Channel. */
export type PetHeadChannel = {
  subscribe(handler: (message: HeadMessage) => Promise<void>): () => void;
  readContext(petId: string, before: number, replyTo?: string): Promise<HeadContext>;
  reply(petId: string, messageId: string, body: string, signal: AbortSignal, options?: HeadReplyOptions): Promise<unknown>;
  dispatch(petId: string, messageId: string, signal: AbortSignal, boundSessionId?: string, priority?: boolean, independentInput?: string): Promise<unknown>;
  stop?(petId: string, messageId: string, target: HeadStopTarget, signal: AbortSignal): Promise<void>;
  readBoundSessionId?(petId: string): Promise<string | undefined>;
  readMessage?(petId: string, messageId: string): Promise<HeadMessage | undefined>;
  /** Undefined for ordinary chat, null for a review reply this Head must ignore. */
  bindReview?(petId: string, messageId: string, signal: AbortSignal): Promise<BoundHeadReview | null | undefined>;
};

export type PetHeadChannelOperations = {
  saveSummary?(message: HeadMessage, summary: string, signal: AbortSignal): Promise<void>;
  readContext(channelId: string, petId: string, before: number, replyTo?: string): Promise<HeadContext>;
  reply(channelId: string, petId: string, messageId: string, body: string, signal: AbortSignal, options?: HeadReplyOptions): Promise<unknown>;
  dispatch(channelId: string, petId: string, messageId: string, signal: AbortSignal, boundSessionId?: string, priority?: boolean, independentInput?: string): Promise<unknown>;
  stop?(channelId: string, petId: string, messageId: string, target: HeadStopTarget, signal: AbortSignal): Promise<void>;
  readBoundSessionId?(channelId: string, petId: string): Promise<string | undefined>;
  readMessage?(channelId: string, petId: string, messageId: string): Promise<HeadMessage | undefined>;
  bindReview?(channelId: string, petId: string, messageId: string, signal: AbortSignal): Promise<BoundHeadReview | null | undefined>;
};

/** Bind Channel operations and the Studio live bus to this instance's owner Channel. */
export function bindPetHeadChannel(
  channelId: string,
  operations: PetHeadChannelOperations,
  subscribe: Studio['subscribe'],
): PetHeadChannel {
  const readMessage = operations.readMessage;
  const readBoundSessionId = operations.readBoundSessionId;
  return {
    subscribe: handler => subscribe(async event => {
      if (event.source !== 'channel' || event.topic !== channelId || event.type !== 'channel.message.created') return;
      const message = event.payload as HeadMessage | undefined;
      if (!message || message.channelId !== channelId || !message.author) return;
      await handler(message);
    }, { source: 'channel', topic: channelId }),
    readContext: (petId, before, replyTo) => operations.readContext(channelId, petId, before, replyTo),
    reply: (petId, messageId, body, signal, options) => operations.reply(channelId, petId, messageId, body, signal, options),
    dispatch: (...args) => operations.dispatch(channelId, ...args),
    ...(operations.stop ? { stop: (...args) => operations.stop!(channelId, ...args) } : {}),
    ...(operations.bindReview ? { bindReview: (...args) => operations.bindReview!(channelId, ...args) } : {}),
    ...(readBoundSessionId ? { readBoundSessionId: (petId: string) => readBoundSessionId(channelId, petId) } : {}),
    ...(readMessage ? { readMessage: (petId: string, messageId: string) => readMessage(channelId, petId, messageId) } : {}),
  };
}

async function refineSummary(
  message: HeadMessage,
  summarize: ReturnType<typeof createHeadModel>['summarize'],
  save: NonNullable<PetHeadChannelOperations['saveSummary']>,
  lifetime: AbortSignal,
) {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(10_000)]);
  let listener: Disposable | undefined;
  try {
    const summary = await Promise.race([
      new Promise<undefined>(resolve => { listener = addAbortListener(signal, () => resolve(undefined)); }),
      summarize(message.body, signal),
    ]);
    if (summary && !signal.aborted) await save(message, summary, signal);
  } catch {
    // The committed excerpt is final on any provider, lifecycle or storage failure.
  } finally {
    listener?.[Symbol.dispose]();
  }
}

/** Attach the Head to one live Pet; PetInstance owns the signal and calls the disposer. */
export function attachPetHead(input: {
  pet: StudioPetRegistration;
  description?: string;
  channel: PetHeadChannelOperations;
  subscribe: Studio['subscribe'];
  readExecution: PetDispatchPort['readExecution'];
  onDispatchLifecycle: PetDispatchPort['onDispatchLifecycle'];
  readSession?: ReadSession;
  resolveModel: () => StudioModelEndpoint;
  onDiagnostic?: (event: HeadRelevanceDiagnostic) => void;
}, signal: AbortSignal): () => void {
  signal.throwIfAborted();
  const { pet, description, subscribe } = input;
  const channel = bindPetHeadChannel(pet.channelId, input.channel, subscribe);
  const model = createHeadModel(input.resolveModel);
  const handleMessage = createPetHead({
    pet,
    ...(description ? { description } : {}),
    channel,
    readExecution: input.readExecution,
    readSession: input.readSession,
    chooseRoute: model.chooseRoute,
    onDiagnostic: input.onDiagnostic,
    chooseResponse: model.chooseResponse,
    chooseReview: model.chooseReview,
  });
  // The bus serializes each subscriber. Never put the preview request on
  // that FIFO. Keep one optional request per live Head and no backlog.
  const detached = new AbortController();
  const lifetime = AbortSignal.any([signal, detached.signal]);
  let summarizing = false;
  const unsubscribeMessages = channel.subscribe(async message => {
    if (message.author.kind !== 'pet' || message.author.id !== pet.petId) return handleMessage(message, signal);
    const save = input.channel.saveSummary;
    if (!save || !message.summary || !message.externalRef || message.replyTo || message.body.length > 24_000
      || lifetime.aborted || summarizing) return;
    summarizing = true;
    void refineSummary(message, model.summarize, save, lifetime).finally(() => { summarizing = false; });
  });
  const notifyReview: Parameters<PetDispatchPort['onDispatchLifecycle']>[0] = event => {
    const review = event.pendingInterrupt;
    if (signal.aborted || event.state !== 'waiting' || review?.payload.kind !== 'human_review'
      || event.scope?.namespace !== 'channel' || event.scope.id !== pet.channelId || !event.sessionId) return;
    const source = event.sourceMessageId ?? (event.origin?.namespace === 'channel' ? event.origin.id : undefined);
    if (!source) return;
    // Use the authoritative wait, not model output or the global queue status.
    // The current options and command stay in the existing Session review panel.
    void channel.reply(pet.petId, source, '任务已暂停。请先打开此 Pet 的会话，在审批页核对具体操作和参数。单项审批可由有权限的原请求人直接回复本条提醒，允许一次或拒绝。其他情况请在审批页处理。', signal, {
      preventPetMentions: true, pendingReview: { sessionId: event.sessionId, interruptId: review.interruptId },
      reviewWait: { dispatchId: event.dispatchId, pendingInterrupt: review },
    }).catch(() => {
      if (!signal.aborted) console.warn('[studio] Pet Head could not post a review reminder.');
    });
  };
  try {
    const unsubscribeDispatch = input.onDispatchLifecycle(notifyReview);
    return () => { detached.abort(); unsubscribeDispatch(); unsubscribeMessages(); };
  } catch (error) {
    detached.abort();
    unsubscribeMessages();
    throw error;
  }
}

/** Create the judgment for an instance; the instance owns the subscription. */
export function createPetHead(options: {
  pet: StudioPetRegistration;
  description?: string;
  channel: PetHeadChannel;
  readExecution: PetDispatchPort['readExecution'];
  readSession?: ReadSession;
  chooseRoute: ReturnType<typeof createHeadModel>['chooseRoute'];
  onDiagnostic?: (event: HeadRelevanceDiagnostic) => void;
  chooseResponse: ReturnType<typeof createHeadModel>['chooseResponse'];
  chooseReview?: ReturnType<typeof createHeadModel>['chooseReview'];
}): (message: HeadMessage, signal: AbortSignal) => Promise<void> {
  const InputState = Annotation.Root({ input: Annotation<HeadInput>() });
  const State = Annotation.Root({
    ...InputState.spec,
    messages: Annotation<AIMessage[]>(),
    boundSessionId: Annotation<string | undefined>(),
    execution: Annotation<PetDispatchExecution | undefined>(),
    responseInput: Annotation<HeadDispatchInput>(),
  });
  type State = typeof State.State;

  function reportRoute(input: HeadInput, outcome: HeadRelevanceDiagnostic['outcome'], code?: string) {
    try {
      options.onDiagnostic?.({ petId: input.pet.petId, channelId: input.message.channelId,
        messageId: input.message.messageId, outcome, attempts: 1, ...(code ? { code } : {}) });
    } catch { /* Diagnostics cannot change behavior. */ }
  }

  async function withDecisionError<Result>(input: HeadInput, phase: 'relevance' | 'dispatch', signal: AbortSignal, run: () => Promise<Result>): Promise<Result> {
    try {
      return await run();
    } catch (error) {
      const peer = input.message.author.kind === 'pet';
      if (phase === 'relevance') {
        const code = signal.aborted ? 'aborted' : error instanceof HeadDecisionFailure ? error.code
          : error instanceof ToolInputParsingException ? 'malformed' : 'provider_error';
        reportRoute(input, 'error', code);
      }
      // Do not publish or log provider payloads or invalid tool arguments.
      const failure = new Error(phase === 'relevance' ? 'Invalid Pet Head relevance result.' : 'Invalid Pet Head dispatch judgment.');
      if (!signal.aborted && (!peer || phase === 'dispatch')) {
        try {
          await options.channel.reply(options.pet.petId, input.message.messageId,
            '这条消息处理失败，未提交执行。', signal, peer ? { preventPetMentions: true } : undefined);
        } finally { throw failure; }
      }
      throw failure;
    }
  }

  function readExecution(sessionId: string) {
    return options.readExecution({ sessionId, scope: { namespace: 'channel', id: options.pet.channelId } });
  }

  // Freeze the observed identity before either model request. Only HeadInput
  // goes to the relevance model, even when there is a live execution.
  async function observe(_state: State, { signal }: LangGraphRunnableConfig) {
    const boundSessionId = await options.channel.readBoundSessionId?.(options.pet.petId);
    signal?.throwIfAborted();
    const snapshot = boundSessionId ? readExecution(boundSessionId) : undefined;
    const execution = snapshot?.active ? { ...snapshot, active: structuredClone(snapshot.active) } : snapshot;
    return { boundSessionId, execution };
  }

  async function stillCurrent(active: ActiveExecution) {
    const binding = await options.channel.readBoundSessionId?.(options.pet.petId);
    if (!binding || binding !== active.sessionId) return false;
    const live = readExecution(binding).active;
    return live?.dispatchId === active.dispatchId && live.requestId === active.requestId
      && live.sessionId === binding && live.scope?.namespace === 'channel' && live.scope.id === options.pet.channelId
      && sourceId(live) === sourceId(active);
  }

  async function prepareResponse({ input, boundSessionId, execution }: State, { signal }: LangGraphRunnableConfig) {
    const { message, context } = input;
    if (!signal || signal.aborted) return;
    const { active, queued, recent } = execution ?? { queued: [], recent: [] };
    const activeId = active && sourceId(active);
    const pendingInputs = queued.flatMap(item => {
      const messageId = sourceId(item);
      return messageId ? [{ messageId }] : [];
    });
    let activeSource: HeadMessage | undefined;
    if (activeId && activeId !== message.messageId && !context.messages.some(source => source.messageId === activeId)
      && context.referencedMessage?.messageId !== activeId && options.channel.readMessage) {
      try {
        const source = await options.channel.readMessage(options.pet.petId, activeId);
        if (source?.channelId === message.channelId && source.messageId === activeId && source.sequence < message.sequence) activeSource = source;
      } catch {
        // Missing source text does not invalidate execution facts.
      }
    }
    if (signal.aborted) return;
    const scoped = boundSessionId && active?.sessionId === boundSessionId
      && active.scope?.namespace === 'channel' && active.scope.id === message.channelId;
    return {
      responseInput: {
        ...input,
        ...(scoped && options.channel.stop && message.author.kind === 'human' ? { canStop: true } : {}),
        ...(active ? { activeExecution: fact(active) } : {}),
        ...(pendingInputs.length ? { pendingInputs } : {}),
        ...(recent.length ? { recent: recent.map(item => ({ ...fact(item), status: item.state })) } : {}),
        ...(activeSource ? { activeSource } : {}),
        ...(scoped && activeId && active?.requestId && options.readSession ? { canReadSession: true } : {}),
      },
    };
  }

  async function stopObserved({ input, execution }: State, intent: HeadStopIntent, signal: AbortSignal) {
    const active = execution?.active;
    if (!active?.sessionId || !options.channel.stop || input.message.author.kind !== 'human'
      || intent.sourceMessageId !== sourceId(active)) {
      return '没能确认你要停的是哪项工作，没有发起停止。';
    }
    try {
      if (!await stillCurrent(active)) return '执行状态已变化，没有发起停止。';
      signal.throwIfAborted();
      await options.channel.stop(input.pet.petId, input.message.messageId, {
        sessionId: active.sessionId, dispatchId: active.dispatchId, sourceMessageId: sourceId(active),
      }, signal);
      return '原执行已中断。';
    } catch {
      return '未能确认原执行已停止。';
    }
  }

  async function chooseResponse(state: State, { signal }: LangGraphRunnableConfig) {
    if (!signal || signal.aborted) return;
    const { input, responseInput, boundSessionId, execution } = state;
    const calls = await withDecisionError(input, 'dispatch', signal, async () =>
      parseHeadCalls(responseInput, await options.chooseResponse(responseInput, signal)));
    if (signal.aborted) return;
    if (calls.readSession) {
      const active = execution?.active;
      let session: HeadSession | undefined;
      if (active && options.readSession) {
        session = await readSessionFacts(options.readSession, active, signal);
        if (session && !await stillCurrent(active).catch(() => false)) session = undefined;
      }
      return new Command({
        update: { responseInput: { ...responseInput, canReadSession: false, session: session ?? null } },
        goto: 'chooseResponse',
      });
    }

    // A stop clears earlier unstarted inputs. Issue it first, independently
    // of the new submission. Only Host controls when admitted work can run.
    const { message, pet } = input;
    const { response, stop, submit } = calls;
    const peer = message.author.kind === 'pet';
    const acknowledgment = response?.reply?.trim();
    const notes: string[] = [];
    if (stop) notes.push(await stopObserved(state, stop, signal));
    if (signal.aborted) return;
    let dispatchFailure: string | undefined;
    if (submit) {
      try {
        await options.channel.dispatch(pet.petId, message.messageId, signal, boundSessionId, !peer && submit.replacePending,
          submit.excerpts?.join('\n'));
        if (stop) notes.push('新请求已提交。');
      } catch (error) {
        const timedOut = error instanceof Error && error.name === 'TimeoutError';
        dispatchFailure = timedOut ? 'dispatch timed out' : 'dispatch';
        notes.push(timedOut ? '提交超时，未能确认新请求已提交。' : '未能确认新请求已提交。');
      }
    }
    if (signal.aborted) return;
    // Reserve space for authoritative stop and admission outcomes.
    const suffix = notes.join('\n\n');
    const reply = [acknowledgment && petTimelineText(acknowledgment, 500 - (suffix ? suffix.length + 2 : 0)), suffix]
      .filter(Boolean).join('\n\n');
    let replyFailed = false;
    if (reply) {
      try {
        await options.channel.reply(pet.petId, message.messageId, reply, signal, peer ? { preventPetMentions: true } : undefined);
      } catch { replyFailed = true; }
    }
    const failures = [replyFailed ? 'reply' : undefined, dispatchFailure].filter(Boolean);
    if (failures.length) throw new Error(`Pet Head processing failed: ${failures.join(', ')}.`);
    return new Command({ goto: END });
  }

  const routeTools = createHeadRouteTools(reportRoute);
  const routeToolNode = new ToolNode<State>(routeTools, { handleToolErrors: false });

  const graph = new StateGraph({ stateSchema: State, input: InputState })
    .addNode('observe', observe)
    .addNode('relevance', async ({ input }, { signal }) => {
      const response = await withDecisionError(input, 'relevance', signal!, () => options.chooseRoute(input, signal!, routeTools));
      if (toolsCondition({ messages: [response] }) === END) reportRoute(input, 'unrelated');
      return { messages: [response] };
    })
    .addNode('routeTools', (state: State, config: LangGraphRunnableConfig) =>
      withDecisionError(state.input, 'relevance', config.signal!, () => routeToolNode.invoke(state, config)),
    { ends: ['prepareResponse', END] })
    .addNode('prepareResponse', prepareResponse)
    .addNode('chooseResponse', chooseResponse, { ends: ['chooseResponse', END] })
    .addEdge(START, 'observe')
    .addConditionalEdges('observe', ({ input }) => input.addressed ? 'prepareResponse' : 'relevance', ['prepareResponse', 'relevance'])
    .addConditionalEdges('relevance', toolsCondition, { tools: 'routeTools', [END]: END })
    .addEdge('prepareResponse', 'chooseResponse')
    .compile({ name: 'petHead' });

  return async (message, signal) => {
    if (signal.aborted || message.channelId !== options.pet.channelId || !message.author ||
      (message.author.kind === 'pet' && message.author.id === options.pet.petId)) return;
    // Automated Head replies stay in the Timeline but never trigger another Head.
    if (message.author.kind === 'pet' && message.replyTo) {
      const replyRef = `head-reply:${message.replyTo}`;
      if (message.externalRef === replyRef || message.externalRef?.startsWith(`${replyRef}:review:`)) return;
    }
    // A direct reply to a reminder never enters the ordinary relevance/work
    // graph, including on another Pet, failed lookup, or stale authorization.
    if (message.replyTo && options.channel.bindReview) {
      const target = await options.channel.bindReview(options.pet.petId, message.messageId, signal).catch(() => null);
      if (target !== undefined) {
        if (!target || !options.chooseReview || signal.aborted) return;
        try {
          const choice = await options.chooseReview({ body: target.body, optionIds: target.optionIds }, signal);
          if (signal.aborted) return;
          if (choice) return await target.submit(choice);
        } catch { /* Never forward model text, provider errors or review details. */ }
        if (!signal.aborted) await options.channel.reply(options.pet.petId, message.messageId,
          '未能确认审批结果。请在此 Pet 的会话中核对并处理。', signal, { preventPetMentions: true });
        return;
      }
    }
    // The exclusive bound keeps the current message out of its own history.
    const context = await options.channel.readContext(options.pet.petId, message.sequence, message.replyTo);
    if (signal.aborted) return;
    const base = { pet: options.pet, ...(options.description ? { description: options.description } : {}), message, context };
    const input = { ...base, addressed: isHeadAddressed(base) };
    try { await graph.invoke({ input }, { signal }); }
    catch (error) { if (!signal.aborted) throw error; }
  };
}
