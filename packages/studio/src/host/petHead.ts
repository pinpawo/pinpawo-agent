import { addAbortListener } from 'node:events';
import { type AIMessage } from '@langchain/core/messages';
import { ToolInputParsingException } from '@langchain/core/tools';
import { Annotation, Command, END, START, StateGraph, type LangGraphRunnableConfig } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import type { Deliverable } from '@pinpawo/agent-contracts';
import type { PetDispatchExecution, PetDispatchPort } from '../dispatch/contracts';
import type { PetSessionPort } from 'pinpawo/host-runtime';
import type { Studio, StudioModelEndpoint } from '../studioContract';
import type { StudioPetRegistration } from '../types';
import { createHeadModel, createHeadResponseTools, createHeadRouteTools, HeadDecisionFailure, type HeadRelevanceDiagnostic } from './petHeadModel';

/** The committed Timeline message as seen by a Pet. */
export type HeadMessage = {
  sequence: number;
  messageId: string;
  channelId: string;
  author: { kind: 'human' | 'pet'; id: string };
  occurredAt: string;
  body: string;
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
class HeadResponseFailure extends Error {}

export type HeadResponse = { shouldDispatch: boolean; reply: string | null };
export type HeadInput = { pet: StudioPetRegistration; description?: string; message: HeadMessage; context: HeadContext; addressed?: boolean };
export type HeadStopIntent = { sourceMessageId?: string; thenSubmit: boolean };
export type HeadStopTarget = { sessionId: string; dispatchId: string; sourceMessageId?: string };
type HeadTaskFact = {
  messageId?: string;
  kind?: 'review-answer';
  status: PetDispatchExecution['recent'][number]['state'] | 'running' | 'queued';
};
type ReadSession = (sessionId: string) => Promise<Awaited<ReturnType<PetSessionPort['snapshot']>> | undefined>;
type HeadSession = {
  activeRunState: 'running' | 'interrupting' | null;
  recordedPlan?: Array<{ status: string; description: string }>;
};
export type HeadDispatchInput = HeadInput & { tasks?: HeadTaskFact[]; activeSource?: HeadMessage; session?: HeadSession | null; canReadSession?: boolean; canStop?: boolean };

async function readSessionFacts(read: ReadSession, sessionId: string, signal: AbortSignal): Promise<HeadSession | undefined> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
  let listener: Disposable | undefined;
  try {
    const result = await Promise.race([
      new Promise<undefined>(resolve => { listener = addAbortListener(deadline, () => resolve(undefined)); }),
      read(sessionId),
    ]);
    const session = result?.session;
    if (deadline.aborted || session?.sessionId !== sessionId) return;
    return {
      activeRunState: session.activeRun?.state ?? null,
      ...(session.currentPlan ? { recordedPlan: session.currentPlan.items.map(({ task, status }) => ({ status, description: task })) } : {}),
    };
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

type HeadReplyOptions = { preventPetMentions?: boolean; pendingReview?: { sessionId: string; interruptId: string } };

/** The Head's narrow view of its owner Channel. */
export type PetHeadChannel = {
  subscribe(handler: (message: HeadMessage) => Promise<void>): () => void;
  readContext(petId: string, before: number, replyTo?: string): Promise<HeadContext>;
  reply(petId: string, messageId: string, body: string, signal: AbortSignal, options?: HeadReplyOptions): Promise<unknown>;
  dispatch(petId: string, messageId: string, signal: AbortSignal, boundSessionId?: string): Promise<unknown>;
  stop?(petId: string, messageId: string, target: HeadStopTarget, thenSubmit: boolean, signal: AbortSignal): Promise<void>;
  readBoundSessionId?(petId: string): Promise<string | undefined>;
  readMessage?(petId: string, messageId: string): Promise<HeadMessage | undefined>;
};

export type PetHeadChannelOperations = {
  readContext(channelId: string, petId: string, before: number, replyTo?: string): Promise<HeadContext>;
  reply(channelId: string, petId: string, messageId: string, body: string, signal: AbortSignal, options?: HeadReplyOptions): Promise<unknown>;
  dispatch(channelId: string, petId: string, messageId: string, signal: AbortSignal, boundSessionId?: string): Promise<unknown>;
  stop?(channelId: string, petId: string, messageId: string, target: HeadStopTarget, thenSubmit: boolean, signal: AbortSignal): Promise<void>;
  readBoundSessionId?(channelId: string, petId: string): Promise<string | undefined>;
  readMessage?(channelId: string, petId: string, messageId: string): Promise<HeadMessage | undefined>;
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
    ...(readBoundSessionId ? { readBoundSessionId: (petId: string) => readBoundSessionId(channelId, petId) } : {}),
    ...(readMessage ? { readMessage: (petId: string, messageId: string) => readMessage(channelId, petId, messageId) } : {}),
  };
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
  });
  const unsubscribeMessages = channel.subscribe(message => handleMessage(message, signal));
  const notifyReview: Parameters<PetDispatchPort['onDispatchLifecycle']>[0] = event => {
    const review = event.pendingInterrupt;
    if (signal.aborted || event.state !== 'waiting' || review?.payload.kind !== 'human_review'
      || event.scope?.namespace !== 'channel' || event.scope.id !== pet.channelId || !event.sessionId) return;
    const source = event.sourceMessageId ?? (event.origin?.namespace === 'channel' ? event.origin.id : undefined);
    if (!source) return;
    // Use the authoritative wait, not model output or the global queue status.
    // The current options and command stay in the existing Session review panel.
    void channel.reply(pet.petId, source, '任务已暂停，等待你确认。请打开此 Pet 的会话查看审批。', signal, {
      preventPetMentions: true, pendingReview: { sessionId: event.sessionId, interruptId: review.interruptId },
    }).catch(() => {
      if (!signal.aborted) console.warn('[studio] Pet Head could not post a review reminder.');
    });
  };
  try {
    const unsubscribeDispatch = input.onDispatchLifecycle(notifyReview);
    return () => { unsubscribeDispatch(); unsubscribeMessages(); };
  } catch (error) {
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
}): (message: HeadMessage, signal: AbortSignal) => Promise<void> {
  const InputState = Annotation.Root({ input: Annotation<HeadInput>() });
  const State = Annotation.Root({
    ...InputState.spec,
    messages: Annotation<AIMessage[]>(),
    boundSessionId: Annotation<string | undefined>(),
    stopTarget: Annotation<HeadStopTarget | undefined>(),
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

  async function prepareResponse({ input }: State, { signal }: LangGraphRunnableConfig) {
    const { message, context } = input;
    if (!signal || signal.aborted) return;

    const boundSessionId = await options.channel.readBoundSessionId?.(options.pet.petId);
    if (signal.aborted) return;
    const execution = boundSessionId
      ? options.readExecution({ sessionId: boundSessionId, scope: { namespace: 'channel', id: message.channelId } })
      : undefined;
    if (signal.aborted) return;
    const { active, queued, recent } = execution ?? { queued: [], recent: [] };
    const taskSourceId = ({ origin, sourceMessageId }: { origin?: { namespace: string; id: string }; sourceMessageId?: string }) =>
      sourceMessageId ?? (origin?.namespace === 'channel' ? origin.id : undefined);
    const activeId = active && taskSourceId(active);
    const tasks: HeadTaskFact[] = [
      ...(active ? [{ messageId: activeId, status: 'running' as const,
        ...(active.resumesDispatchId ? { kind: 'review-answer' as const } : {}) }] : []),
      ...queued.map(item => ({ messageId: taskSourceId(item), status: 'queued' as const })),
      ...recent.map(item => ({ messageId: taskSourceId(item), status: item.state,
        ...(item.resumesDispatchId ? { kind: 'review-answer' as const } : {}) })),
    ];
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
    const stopTarget = options.channel.stop && message.author.kind === 'human' && boundSessionId
      && active?.sessionId === boundSessionId && active.scope?.namespace === 'channel' && active.scope.id === message.channelId
      ? { sessionId: boundSessionId, dispatchId: active.dispatchId, ...(activeId ? { sourceMessageId: activeId } : {}) } : undefined;
    return {
      boundSessionId, stopTarget,
      responseInput: {
        ...input, ...(stopTarget ? { canStop: true } : {}), ...(tasks.length ? { tasks } : {}), ...(activeSource ? { activeSource } : {}),
        ...(active && boundSessionId && options.readSession ? { canReadSession: true } : {}),
      },
    };
  }

  async function respond({ input, boundSessionId }: State, response: HeadResponse, signal: AbortSignal) {
    if (signal.aborted) return;
    const { message } = input;
    const peer = message.author.kind === 'pet';
    let reply = response.reply?.trim() ?? '';
    let dispatchFailure: string | undefined;
    if (response.shouldDispatch) {
      try {
        if (boundSessionId) await options.channel.dispatch(options.pet.petId, message.messageId, signal, boundSessionId);
        else await options.channel.dispatch(options.pet.petId, message.messageId, signal);
      } catch (error) {
        dispatchFailure = error instanceof Error && error.name === 'TimeoutError' ? 'dispatch timed out' : 'dispatch';
      }
    }
    if (signal.aborted) return;
    if (dispatchFailure) {
      const note = dispatchFailure === 'dispatch timed out' ? '派发超时，本次没有入队。' : '本次未能确认新任务已提交。';
      reply = reply ? `${reply}\n\n${note}` : note;
    }
    let replyFailed = false;
    if (reply) {
      try {
        await options.channel.reply(options.pet.petId, message.messageId, reply, signal, peer ? { preventPetMentions: true } : undefined);
      } catch { replyFailed = true; }
    }
    const failures = [replyFailed ? 'reply' : undefined, dispatchFailure].filter(Boolean);
    if (failures.length) throw new HeadResponseFailure(`Pet Head processing failed: ${failures.join(', ')}.`);
  }

  const routeTools = createHeadRouteTools(reportRoute);
  const routeToolNode = new ToolNode<State>(routeTools, { handleToolErrors: false });
  const responseTools = createHeadResponseTools<State>({
    async readSession({ state: { responseInput, boundSessionId }, signal }) {
      const session = boundSessionId && options.readSession
        ? await readSessionFacts(options.readSession, boundSessionId, signal!) : undefined;
      // A fresh model request sees the same facts plus the read result, not a replay of tool-call history.
      return new Command({
        update: { responseInput: { ...responseInput, canReadSession: false, session: session ?? null } },
        goto: 'chooseResponse',
      });
    },
    respond: (response, { state, signal }) => respond(state, response, signal!),
    async stop(intent, { state: { input, stopTarget }, signal }) {
      if (!signal || signal.aborted) return;
      const { message, pet } = input;
      if (!stopTarget || !options.channel.stop || message.author.kind !== 'human'
        || (intent.sourceMessageId !== undefined && intent.sourceMessageId !== stopTarget.sourceMessageId)) {
        await options.channel.reply(pet.petId, message.messageId, '没能确认你要停的是哪项工作，没有发起停止。', signal);
        return;
      }
      let text: string;
      try {
        await options.channel.stop(pet.petId, message.messageId, stopTarget, intent.thenSubmit, signal);
        text = intent.thenSubmit ? '原工作已停止，新工作已提交。' : '原工作已停止。';
      } catch {
        text = intent.thenSubmit ? '未能确认停止并转做。本次没有提交新工作。' : '未能确认原工作已停止。';
      }
      if (!signal.aborted) await options.channel.reply(pet.petId, message.messageId, text, signal);
    },
  });
  const responseToolNode = new ToolNode<State>([responseTools.readSession, responseTools.respond], { handleToolErrors: false });
  const finalToolNode = new ToolNode<State>([responseTools.respond], { handleToolErrors: false });
  const stopToolNode = new ToolNode<State>([responseTools.respond, responseTools.stop], { handleToolErrors: false });
  const allResponseToolNode = new ToolNode<State>([responseTools.readSession, responseTools.respond, responseTools.stop], { handleToolErrors: false });

  const graph = new StateGraph({ stateSchema: State, input: InputState })
    .addNode('relevance', async ({ input }, { signal }) => {
      const response = await withDecisionError(input, 'relevance', signal!, () => options.chooseRoute(input, signal!, routeTools));
      if (toolsCondition({ messages: [response] }) === END) reportRoute(input, 'unrelated');
      return { messages: [response] };
    })
    .addNode('routeTools', (state: State, config: LangGraphRunnableConfig) =>
      withDecisionError(state.input, 'relevance', config.signal!, () => routeToolNode.invoke(state, config)),
    { ends: ['prepareResponse', END] })
    .addNode('prepareResponse', prepareResponse)
    .addNode('chooseResponse', async ({ input, responseInput }, { signal }) => {
      const response = await withDecisionError(input, 'dispatch', signal!,
        () => options.chooseResponse(responseInput, signal!, responseTools));
      return { messages: [response] };
    })
    .addNode('responseTools', async (state: State, config: LangGraphRunnableConfig) => {
      const { canReadSession, canStop } = state.responseInput;
      const node = canStop ? (canReadSession ? allResponseToolNode : stopToolNode) : (canReadSession ? responseToolNode : finalToolNode);
      try {
        return await node.invoke(state, config);
      } catch (error) {
        if (error instanceof HeadResponseFailure) throw error;
        return withDecisionError(state.input, 'dispatch', config.signal!, async () => { throw error; });
      }
    }, { ends: ['chooseResponse', END] })
    .addConditionalEdges(START, ({ input }) => input.addressed ? 'prepareResponse' : 'relevance', ['prepareResponse', 'relevance'])
    .addConditionalEdges('relevance', toolsCondition, { tools: 'routeTools', [END]: END })
    .addEdge('prepareResponse', 'chooseResponse')
    .addConditionalEdges('chooseResponse', toolsCondition, { tools: 'responseTools', [END]: END })
    .compile({ name: 'petHead' });

  return async (message, signal) => {
    if (signal.aborted || message.channelId !== options.pet.channelId || !message.author ||
      (message.author.kind === 'pet' && message.author.id === options.pet.petId)) return;
    // Automated Head replies stay in the Timeline but never trigger another Head.
    if (message.author.kind === 'pet' && message.replyTo) {
      const replyRef = `head-reply:${message.replyTo}`;
      if (message.externalRef === replyRef || message.externalRef?.startsWith(`${replyRef}:review:`)) return;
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
