import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { messagesStateReducer } from '@langchain/langgraph';
import {
  createEntryGoal, getAgentMessageRunId, mainConversationMessages, modelContextMessages, queryAgentMessages,
  setAgentMessageMetadata,
} from '../../../../../packages/pet-agent/src/agent/messages';
import { compactOrchestratorMessages, isContextCompactionMessage } from '../../../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { Script } from '../../queue-root-fixture';
import { createStudioPetModelObserver } from '../../studio-pet-model-observer';
import { scenarios, type Scenario } from './cases';

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const schedules = { full: [], once: [30], repeated: [10, 20, 30], return: [30, 60, 90, 120] } as const;
export type Schedule = keyof typeof schedules;
export type Summary = { at: number; inputHash: string; summary: string };
export const goalMessages = (messages: BaseMessage[]) => queryAgentMessages(messages).goals('all').select().messages;

// Reconstruct only the lanes consumed by Worker. A conversation turn with a
// direct answer contributes no goal, even if the user changed a requirement.
function exchange([user, goal, reply]: Scenario['history'][number], index: number) {
  const runId = 'turn-' + (index + 1);
  return [
    setAgentMessageMetadata(new HumanMessage({ id: 'user-' + runId, content: user }), { runId }),
    ...(goal ? [createEntryGoal(runId, goal)] : []),
    setAgentMessageMetadata(new AIMessage({ id: 'reply-' + runId, content: reply }), { runId }),
  ];
}

// Force the boundaries, leaving the production retention policy intact. Later
// compressions receive the previous summary and the intervening conversation.
export async function prepare(spec: Scenario, schedule: Schedule, source: BaseChatModel | Summary[]) {
  assert.equal(spec.history.length, schedule === 'return' ? 120 : 30);
  if (Array.isArray(source)) assert.equal(source.length, schedules[schedule].length, 'Incomplete summary chain');
  const model = Array.isArray(source) ? new Script(source.map(s => new AIMessage(s.summary))) : source;
  const turns = spec.history.map(exchange);
  let messages: BaseMessage[] = [];
  let from = 0;
  const summaries: Summary[] = [];
  for (const at of schedules[schedule]) {
    messages.push(...turns.slice(from, at).flat());
    const observer = createStudioPetModelObserver({ petRole: 'lifecycle-summary', captureSyntheticContent: true });
    // Parallel cached replays may complete before a background observer runs.
    observer.callback.awaitHandlers = true;
    const compressed = await compactOrchestratorMessages({
      messages, model, runnableConfig: { callbacks: [observer.callback], signal: AbortSignal.timeout(180_000) },
    });
    assert.ok(compressed.compacted);
    const trace = observer.read()[0];
    const input = trace.prompts[0].messages.map(m => m.text);
    const summary = trace.responses[0].text;
    assert.ok(summary?.trim());
    const previous = messages.find(isContextCompactionMessage);
    if (from) assert.ok(previous && input.some(text => text?.includes(previous.text)));
    const record = { at, inputHash: digest(input), summary: summary! };
    if (Array.isArray(source)) assert.deepEqual(record, source[summaries.length]);
    summaries.push(record);
    messages = messagesStateReducer(messages, compressed.messages);
    assert.equal(messages.filter(isContextCompactionMessage).length, 1);
    from = at;
  }
  messages.push(...turns.slice(from).flat());
  assert.deepEqual(goalMessages(messages).map(m => m.text), spec.history.flatMap(([, goal]) => goal ? [goal] : []));
  // The replay varies goals in the Worker's actual input, excluding summarized main exchanges.
  return { messages: modelContextMessages(messages), summaries };
}

export const arms = ['all', 'linked', 'three', 'latest'] as const;
const diagnosticArms = ['all', 'original'] as const;
export type Arm = typeof arms[number] | 'original';

// Two fresh paired draws per frozen 120-turn summary, kept separate from
// the main comparison. Only the fixture knows the exact interruption span.
export function* experiments() {
  for (const [scenario, spec] of Object.entries(scenarios)) {
    for (const schedule of Object.keys(schedules) as Schedule[]) {
      if ((schedule === 'return') !== (spec.history.length === 120)) continue;
      for (const repeat of [1, 2]) {
        const batch = [scenario, schedule, repeat].join('-');
        const base = { scenario, spec, schedule, repeat, batch };
        yield { ...base, id: batch, arms };
        if (schedule === 'return') for (const draw of [1, 2]) {
          yield { ...base, id: batch + '-focus' + draw, arms: diagnosticArms };
        }
      }
    }
  }
}

// Truncate the eval input only. Explicit handoffs will append one new goal;
// implicit continuations reuse the latest retained one. The native Worker
// always runs its normal .main().goals('all') query over the supplied state.
export function retain(messages: BaseMessage[], arm: Arm, continuing: boolean) {
  const goals = goalMessages(messages);
  if (arm === 'all') return messages;
  const keep = new Set<BaseMessage>();
  if (arm === 'original') {
    for (const goal of goals) {
      const turn = Number(getAgentMessageRunId(goal)!.slice('turn-'.length));
      if (turn <= 20 || turn > 110) keep.add(goal);
    }
  } else if (arm === 'linked') {
    const runs = new Set(mainConversationMessages(messages).filter(HumanMessage.isInstance).map(getAgentMessageRunId));
    for (const goal of goals) if (runs.has(getAgentMessageRunId(goal))) keep.add(goal);
    if (continuing && goals.length) keep.add(goals.at(-1)!);
  } else {
    const count = (arm === 'three' ? 3 : 1) - Number(!continuing);
    for (const goal of goals.slice(Math.max(0, goals.length - count))) keep.add(goal);
  }
  const remove = new Set(goals.filter(g => !keep.has(g)));
  return messages.filter(m => !remove.has(m));
}
