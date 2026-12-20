// Run the server's real admission, session readback, event projection and graph service.
// Only the in-process peer, scripted model/catalog and test identity are supplied here.
import assert from 'node:assert/strict';
import { ServerChatHandler, type HostTurnOutcome } from '../../../../services/host/src/agent/serverChatHandler';
import { ServerTuiSessionService } from '../../../../services/host/src/session/serverTuiSessions';
import { InflightRequestController } from '../../../../services/host/src/inflightRequestController';
import { buildHostRuntimeConfig } from '../../../../services/host/src/config/runtimeConfig';
import { createTestModelServerDeps } from '../../../../services/host/src/testing/modelProfiles';
import { FileSaver } from '../../../../services/host/src/fileSaver';
import type { HostGraphService } from '../../../../services/host/src/agent/agentGraphService';
import type { AgentChannelSetup } from '../../../../services/host/src/agent/agentChannel';
import type { AgentSessionTurnRequest, AgentSessionTurnResult } from '../../../../services/host/src/agent/chatSessionAdapter';

export function answerSession(dir: string, setup: AgentChannelSetup, graphService: HostGraphService) {
  const checkpointer = setup.graphConfig.checkpoint;
  assert.ok(checkpointer instanceof FileSaver);
  const deps = { petId: 'eval', runtimeConfig: buildHostRuntimeConfig(dir), ...createTestModelServerDeps() };
  const tuiSessions = new ServerTuiSessionService({
    runtimeConfig: deps.runtimeConfig, checkpointer, graphService,
    defaultModelProfileId: deps.modelProfiles.defaultProfileId,
  });
  const session = tuiSessions.adoptInitialThread(deps.petId, setup.input.threadId!);
  assert.equal(session.threadId, setup.input.threadId);
  tuiSessions.buildChatSetup = () => setup;
  const peer = { isConnected: () => true, send: () => true };
  return { deps, tuiSessions, session, peer };
}

export async function serverTurn(dir: string, setup: AgentChannelSetup, graphService: HostGraphService,
  request: AgentSessionTurnRequest, forms: number[],
  accepted: (count: number) => void): Promise<AgentSessionTurnResult | { status: 'failed' }> {
  const { deps, tuiSessions, session, peer } = answerSession(dir, setup, graphService);
  let outcome: HostTurnOutcome | undefined;
  const handler = new ServerChatHandler({
    graphService, tuiSessions,
    inflightRequests: new InflightRequestController({ emitOperation() {}, sendControl() {} }),
    publishRuntimeEvent(_, event) {
      if (event.type === 'interrupt.requested') forms.push(event.pendingInterrupt.payload.interactions.length);
    },
    runReviewTurn: async (_, __, run) => outcome = await run(),
  });
  if (request.kind === 'user_message') {
    outcome = await handler.runHostTurn(peer, request, deps, session);
  } else {
    const { decisions } = request.resume.value as { decisions: { reviewId: string; selectedOptionId: string }[] };
    await handler.handleInterruptResume(peer, {
      type: 'interrupt.resume', requestId: request.requestId, interruptId: request.resume.interruptId,
      value: { decisions: decisions.map(({ reviewId, selectedOptionId }) => ({ interactionId: reviewId, selectedOptionId })) },
    }, deps, session, error => {
      assert.equal(error, undefined);
      accepted(decisions.length);
    });
  }
  assert.ok(outcome);
  if (outcome.outcome === 'completed') return { status: 'completed', reply: outcome.reply };
  // The server can report failure when an action re-interrupts with the
  // same ID. Measure the live failure and the next process's read separately.
  if (outcome.outcome === 'failed' && request.kind === 'resume'
    && outcome.pendingInterrupt?.interruptId === request.resume.interruptId) return { status: 'failed' };
  if (outcome.outcome !== 'waiting') throw outcome.error ?? new Error('Unexpected Host stop');
  const pending = await tuiSessions.readSessionPendingInterrupt(deps, session);
  const card = handler.buildPendingInterruptSnapshot(deps, pending);
  assert.ok(pending && card && card.pendingInterrupt.interruptId === outcome.pendingInterrupt.interruptId);
  return { status: 'waiting', pendingInterrupt: pending };
}
