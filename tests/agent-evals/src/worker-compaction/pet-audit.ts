import assert from 'node:assert/strict';
import { gradeLedger } from './fixture';
import { petCase, type Scenario, type runPetRoot } from './pet-root';
import type { events } from './worker-crossing';

type Result = Awaited<ReturnType<typeof runPetRoot>>;
type Event = ReturnType<typeof events>[number] & { turn?: number; name?: string; toolCallId?: string };

// Regrade from the ledger and delivered values. The two free-text handover
// answers are assessed separately, with the experimental arm hidden.
export function petOutcome(scenario: Scenario, result: Pick<Result, 'seed' | 'effects' | 'finalText'>) {
  const { task } = petCase(scenario, result.seed);
  const revision = scenario === 'gap' || scenario === 'correction' ? task.reviseEvidence(scenario) : null;
  const ledger = gradeLedger(task.active, task.withdrawn, result.effects, result.finalText);
  const fresh = revision && revision.required.every(id => result.finalText.includes(id));
  return { ...ledger, fresh, ledgerAndDetails: ledger.passed && fresh !== false };
}

// Keep the small-window population intact even when Entry answers directly
// or a new work item has no private history to compress.
export function petObservation(scenario: Scenario, result: Result, log: Event[]) {
  const outcome = petOutcome(scenario, result);
  assert.equal(outcome.ledgerAndDetails, result.ledgerAndDetails);
  const calls = log.filter(e => e.turn === 2 && e.event === 'model.start' && e.role === 'worker');
  const ids = new Set(calls.map(e => e.messages?.find(m => m.source === 'delegation_briefing')?.delegationId));
  const capabilities = new Set(result.executions.filter(x => ids.has(x.delegationId)).map(x => x.capability));
  const compressed = calls.some(e => e.messages?.some(m => m.source === 'worker_summary'));
  // Are the *same* original call IDs replayed after the new user turn?
  // A historical ToolMessage inside a request is not a second tool execution.
  const old = log.filter(e => e.turn === 1 && e.event === 'tool.start' && e.name === 'register_shipment');
  const oldReceipts = old.length > 0 && calls.some(e => {
    const input = e.messages ?? [];
    const user = input.findIndex(m => m.type === 'human' && m.content === result.request);
    const brief = input.findIndex(m => m.source === 'delegation_briefing');
    return user >= 0 && brief > user && old.every(t => t.toolCallId && input.slice(user + 1, brief).some(m =>
      m.type === 'tool' && m.name === 'register_shipment' && m.tool_call_id === t.toolCallId));
  });
  const changed = outcome.fresh !== null;
  const requested = scenario === 'asked' && result.visits.includes(6);
  const rereads = scenario === 'live' ? result.visits.length - new Set(result.visits).size
    : result.visits.length - Number(changed && result.visits.includes(scenario === 'gap' ? 6 : 11));
  assert.equal(result.rereads, rereads);
  // One *unchanged* page was explicitly requested again in 'asked'.
  // Excluding it does not classify any other read as an error.
  return { ...outcome, oldReceipts, requested, compressed, rereads, otherReads: rereads - Number(requested),
    cross: capabilities.has('manifest') && capabilities.has('registry'), interrupted: result.interrupted,
    checkedSix: result.visits.includes(6), calls: calls.length };
}
