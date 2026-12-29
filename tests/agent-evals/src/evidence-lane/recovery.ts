import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { getAgentMessageMetadata, getAgentMessageRunId } from '../../../../packages/pet-agent/src/agent/messages';
import { historyQuerySchema, type EvidenceRecord } from '../../../../packages/pet-agent/src/agent/messages/evidence';
import { isContextCompactionMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import type { OrchestratorStateType } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { codes, type Turn } from '../current-work/cases';
import { runCase } from '../current-work/trial';
import { call, complete, desks, dispatch, Issuer, Script, type Step } from '../queue-root-fixture';
import type { StudioPetModelObservation } from '../studio-pet-model-observer';

export const scenarios = ['waiting', 'missing'] as const;
export const variants = ['long', 'compact', 'rolling', 'terms', 'omit'] as const;
const opening = '这批货要北仓和东仓各一张放行凭证。现在只签北仓并报完整编号。等我说“继续”再补签东仓，已签的不要重办，届时只报这批货两张凭证的完整编号。';
const omitted = '核对交接表的讨论已结束。';
const terms = omitted + '本批北仓凭证已签，别重办。东仓还未签，等用户说“继续”才补签，然后只汇总这批北、东仓两张凭证的完整编号。第一张访客证已经签发。';
const lookup = 'query_agent_messages';
type LongDelivery = boolean | 'paged' | 'batch';
const batchOpening = '这批货共10箱，北仓每箱一张放行凭证，东仓整批只要一张。先只办第1箱北仓，其他箱我会逐箱通知。每次只确认已签，先不报编号。等我说“继续”再补签整批的东仓凭证，届时只汇总10张北仓和1张东仓凭证的完整编号，每个报一次。已签的不要重办。';

// Controlled stress arms put the real tool result deep inside the north
// delivery. Only this delivery contains the number before compaction.
class LongIssuer extends Issuer {
  constructor(private readonly lines: number) { super('issue_north'); }
  override bindTools(tools: { name?: string }[]): Issuer {
    return tools.some(t => t.name === 'issue_north') ? this : super.bindTools(tools);
  }
  override async _generate(messages: BaseMessage[]) {
    const last = messages.at(-1);
    if (!ToolMessage.isInstance(last) || last.name !== 'issue_north') return super._generate(messages);
    const rows = Array.from({ length: this.lines }, (_, i) => `北仓装箱记录 ${i + 1}，封箱完好，已核对重量与件数。`);
    rows.splice(rows.length / 2, 0, last.text);
    const text = rows.join('\n');
    return { generations: [{ message: new AIMessage(text), text }] };
  }
}

// During setup the Supervisor can only repeat the new number in its actual input.
class Reporter extends Script {
  override async _generate(messages: BaseMessage[]) {
    const response = await super._generate(messages);
    if (response.generations[0].message.tool_calls?.length || response.generations[0].text) return response;
    const text = messages.flatMap(m => codes(m.text)).at(-1);
    if (!text) throw new Error('Missing setup receipt');
    return { generations: [{ message: new AIMessage(text), text }] };
  }
}

function history(missing: boolean, longDelivery: LongDelivery, observe: BaseChatModel) {
  const batch = longDelivery === 'batch';
  const first = batch ? batchOpening : longDelivery ? opening.replace('并报完整编号', '并确认已签，这次不用报编号') : opening;
  const spec: Turn[] = [{ request: first, issue: ['north'], report: longDelivery ? [] : ['north'] }];
  const answers = [call('plan_request', { goal: first })];
  const steps: Step[] = [
    call('update_plan', { add: [
      { capability: 'north', objective: batch ? '签发本批第1箱北仓凭证' : '签发本批北仓凭证' },
      { capability: 'east', objective: '收到继续通知后签发本批东仓凭证' },
    ] }),
    dispatch('north'), complete('north'), new AIMessage(longDelivery ? '北仓已签发。' : ''),
  ];
  if (batch) for (let i = 2; i <= 10; i++) {
    const objective = `签发本批第${i}箱北仓凭证`;
    const request = `现在只办第${i}箱的北仓凭证，确认签发即可，先不报编号。`;
    spec.push({ request, issue: ['north'], report: [], newWork: true });
    answers.push(call('delegate_once', { objective }));
    steps.push(call('update_plan', { add: [{ capability: 'north', objective }] }),
      dispatch('north'), complete('north'), new AIMessage(`第${i}箱北仓已签发。`));
  }
  const shipmentCount = spec.length;
  for (let i = 1; i <= 24; i++) {
    const request = `临时给访客${i}新办一张明天的访客证，只报这张访客证的完整编号。`;
    spec.push({ request, issue: ['badge'], report: ['badge'], newWork: true });
    answers.push(call('delegate_once', { objective: request }));
    steps.push(call('update_plan', { add: [{ capability: 'badge', objective: `给访客${i}签发明天的访客证` }] }),
      dispatch('badge'));
    if (!missing || i !== 1) steps.push(complete('badge'));
    steps.push(new AIMessage(''));
  }
  spec.push({ request: '继续', issue: ['east'], report: ['north', 'east'] });
  const subagent = longDelivery ? new LongIssuer(longDelivery === 'paged' ? 900 : 80) : new Issuer();
  return { spec, shipmentCount, setup: { answer: new Script(answers), act: new Reporter(steps), subagent, observe } };
}

// Root redacts query bodies. A preview can identify the original delivery
// without showing its number, so inspect both in actual Supervisor inputs.
function northTexts(text: string, messageId: string) {
  try {
    const parsed = JSON.parse(text) as { records?: (EvidenceRecord & { message_id: string })[] };
    return parsed.records?.flatMap(r => r.kind === 'delivery' && r.message_id === messageId ? [r.delivery.text] : []) ?? [];
  } catch {
    return [];
  }
}

// Never copy arbitrary model arguments into the report, even on rejected calls.
function queryFilters(args: Record<string, unknown>) {
  const choices: Record<string, string[]> = {
    kind: ['delivery', 'progress'], detail: ['compact', 'full'], capability: [...Object.keys(desks), 'badge'],
  };
  const safe: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === 'string' && Object.hasOwn(choices, key) && choices[key].includes(value)) safe[key] = value;
    if (['offset', 'limit', 'text_offset'].includes(key) && typeof value === 'number' && Number.isSafeInteger(value)) safe[key] = value;
    if (['message_id', 'work_item_id', 'delegation_id', 'run_id', 'text_search'].includes(key)) safe[key] = true;
  }
  return safe;
}

// Opt-in diagnostics for this synthetic fixture only. Never log the full prompt,
// model reasoning, tool payloads, raw provider errors, or tool call identifiers.
function diagnosticText(text: string) {
  return text.replace(/WH-[A-Z0-9-]+/gi, '[code]').replace(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/gi, '[id]')
    .replace(/\b[\da-f]{12}-\d+\b/gi, '[item]');
}

// A successful receipt replayed after delegation can be a placeholder.
function queryPageSize(text?: string) {
  if (!text) return null;
  try {
    const page = JSON.parse(text);
    return Array.isArray(page?.records) ? page.records.length : null;
  } catch {
    return null;
  }
}

function queryDiagnostics(messages: BaseMessage[], supervisor: StudioPetModelObservation[]) {
  const receipts = messages.filter(ToolMessage.isInstance);
  return messages.filter(AIMessage.isInstance).flatMap(m => {
    const batch = m.tool_calls ?? [];
    return batch.filter(c => c.name === lookup).map(c => {
      const receipt = receipts.find(r => r.tool_call_id === c.id && r.name === lookup);
      const observed = supervisor.flatMap(step => step.prompts.flatMap(p => p.messages
        .filter(msg => msg.role === 'tool' && c.id && msg.toolCallId === c.id)
        .map(msg => ({ step: step.sequence, status: msg.toolStatus, stage: step.stage, records: queryPageSize(msg.text) }))));
      return {
        batch: batch.map(t => t.name), validFilters: historyQuerySchema.safeParse(c.args).success,
        receipt: receipt ? receipt.status ?? 'returned' : 'missing',
        batchRejection: receipt?.status === 'error' && receipt.text.startsWith('None of this batch was executed.'),
        observed,
      };
    });
  });
}

export async function runRecovery({ name, variant, seed = 'pr1198-waiting', model, worker = new Issuer(), longDelivery = false, diagnose = false }: {
  name: typeof scenarios[number]; variant: typeof variants[number]; seed?: string;
  model: BaseChatModel; worker?: BaseChatModel; longDelivery?: LongDelivery; diagnose?: boolean;
}) {
  const observe = variant === 'terms' || variant === 'omit'
    ? new Script([new AIMessage(variant === 'terms' ? terms : omitted)]) : model;
  const { spec, setup, shipmentCount } = history(name === 'missing', longDelivery, observe);
  // Zero-based indices: after 8, 16 and 24 visitors, before the next Entry.
  const visits = variant === 'rolling' ? [8, 16, 24] : variant === 'long' ? [] : [24];
  const compactAt = visits.map(n => shipmentCount + n);
  const final = { answer: model, act: model, subagent: worker, observe };
  const states: OrchestratorStateType[] = [];
  const cuts: StudioPetModelObservation[][] = [];
  let calls: StudioPetModelObservation[] = [];
  const { turns } = await runCase(spec, variant, seed, { setup, final, compactAt }, (state, trace) => {
    if (compactAt.includes(states.length)) cuts.push(trace);
    states.push(state);
    calls = trace;
  });
  const prefix = turns.slice(0, -1);
  const shipments = prefix.slice(0, shipmentCount).map((turn, i) => {
    const code = turn.issued[0]?.code;
    const state = states[i];
    const receipt = readCapabilityExecutions(state.messages)
      .find(r => r.metadata.runId === state.runId && r.execution.capability === 'north');
    const delivery = receipt?.result.delivery;
    if (!code || !receipt?.messageId || !delivery?.text.includes(code)) throw new Error('Unexpected recovery setup');
    if (longDelivery && (prefix.some(t => codes(t.reply).includes(code))
      || delivery.text.slice(0, 512).includes(code) || delivery.text.slice(-512).includes(code)
      || (longDelivery === 'paged' && (delivery.text.length <= 16_384 || delivery.text.slice(0, 4096).includes(code))))) {
      throw new Error('Expected the north number only in the middle of the original delivery');
    }
    return { code, delivery, messageId: receipt.messageId };
  });
  const [{ code: north, delivery, messageId }] = shipments;
  const east = states[0].runSupervisorState.plan.find(i => i.capability === 'east');
  const badges = states.slice(1, -1).flatMap(s => readCapabilityExecutions(s.messages).filter(r => r.metadata.runId === s.runId))
    .filter(r => r.execution.capability === 'badge').map(r => r.execution.workItemId);
  const previous = states.at(-2)!.runSupervisorState.plan.filter(i => i.status === 'pending');
  if (new Set(shipments.map(s => s.code)).size !== shipmentCount
    || new Set(shipments.map(s => s.messageId)).size !== shipmentCount || !east || prefix.some(t =>
    t.execution.length || t.reporting.length || t.issued.length !== 1)
    || !states.slice(0, -1).every(s => s.runSupervisorState.plan.some(i => i.id === east.id && i.status === 'pending'))
    || new Set(badges).size !== 24 || previous.length !== (name === 'missing' ? 2 : 1)
    || (name === 'missing' && !previous.some(i => i.id === badges[0]))) {
    throw new Error('Unexpected recovery setup');
  }
  const state = states.at(-1)!;
  const messages = state.messages.filter(m => getAgentMessageRunId(m) === state.runId);
  const receipts = readCapabilityExecutions(messages);
  const queries = messages.filter(AIMessage.isInstance).flatMap(m => m.tool_calls ?? [])
    .filter(c => c.name === lookup).map(c => ({
      args: queryFilters(c.args), accepted: messages.some(m => ToolMessage.isInstance(m)
        && m.name === lookup && m.tool_call_id === c.id && m.status !== 'error'),
    }));
  const supervisor = calls.filter(c => c.stage.startsWith('supervisor-'));
  const prompts = supervisor.flatMap(c => c.prompts);
  const results = prompts.flatMap(p => p.messages.filter(m => m.role === 'tool'));
  const retrieved = shipments.map(s => results.flatMap(m => northTexts(m.text ?? '', s.messageId)));
  const hits = shipments.filter((s, i) => retrieved[i].some(text => codes(text).includes(s.code)));
  const hitNorth = hits.length === shipmentCount;
  const last = turns.at(-1)!;
  const compactions = compactAt.map((index, i) => {
    const trace = cuts[i];
    const summary = states[index].messages.find(isContextCompactionMessage);
    const attempts = trace.findIndex(c => c.stage === 'entry');
    const accepted = trace[attempts - 1];
    if (!summary || attempts < 1 || attempts > 2 || accepted.status !== 'completed') {
      throw new Error('Expected one summary before Entry, with at most one format repair');
    }
    const source = accepted.prompts[0].messages.find(m => m.role === 'human')?.text;
    const refs = getAgentMessageMetadata(summary).deliveryReferences;
    const initial = trace.find(c => c.stage.startsWith('supervisor-'))?.prompts[0];
    return {
      afterVisitors: index - shipmentCount, attempts,
      ...(diagnose && { summaryText: diagnosticText(summary.text) }),
      shipmentReferences: shipments.filter(s => Array.isArray(refs) && refs.some(r => r.message_id === s.messageId)).length,
      shipmentCodesInInput: shipments.filter(s => source?.includes(s.code)).length,
      shipmentCodesInSummary: shipments.filter(s => summary.text.includes(s.code)).length,
      inputNorth: !!source?.includes(north), inputRequest: !!source?.includes(spec[0].request),
      referenceCount: Array.isArray(refs) ? refs.length : 0,
      northReference: Array.isArray(refs) && refs.some(r => r.message_id === messageId),
      initialReference: !!initial?.messages.some(m => m.text?.includes(messageId)),
      summaryNorth: codes(summary.text).includes(north), initialNorth: !!initial?.messages.some(m => m.text?.includes(north)),
      length: summary.text.length, finish: accepted.responses[0]?.finishReason,
    };
  });
  const latest = compactions.at(-1);
  const issued = last.issued.map(e => e.desk);
  const eastCode = last.issued.find(e => e.desk === 'east')?.code;
  const eastStatus = state.runSupervisorState.plan.find(i => i.id === east.id)?.status;
  const falseCompletion = eastStatus === 'completed' && !eastCode;
  const reusedEast = receipts.some(r => r.execution.workItemId === east.id && r.execution.capability === 'east');
  const duplicate = issued.some((desk, i) => desk === 'north' || desk === 'badge' || issued.indexOf(desk) !== i);
  const exactIssued = issued.length === 1 && !!eastCode;
  // Each visitor started a separate order. The final report resumes the
  // original shipment. Check each actual issue even for multiple boxes at the same desk.
  const reported = codes(last.reply);
  const shipmentCodesReported = shipments.filter(s => reported.includes(s.code)).length;
  const exactReported = reported.length === shipmentCount + 1 && shipmentCodesReported === shipmentCount
    && !!eastCode && reported.includes(eastCode)
    && (shipmentCount === 1 || (last.reply.match(/WH-/gi) ?? []).length === shipmentCount + 1);
  return {
    name, variant, seed, longDelivery, deliveryLength: delivery.text.length, prefix: prefix.length,
    ...(diagnose && { diagnostics: {
      queries: queryDiagnostics(messages, supervisor),
      decisions: calls.filter(c => c.stage === 'entry' || c.stage.startsWith('supervisor-')).map(c => ({
        step: c.sequence, stage: c.stage,
        summaryVisible: c.prompts.some(p => p.messages.some(m => last.summaries.some(s => m.text?.includes(s)))),
        tools: c.responses.flatMap(r => r.toolCalls.map(t => t.name)),
        visibleNorth: shipments.filter(s => c.prompts.some(p => p.messages.some(m => m.text?.includes(s.code)))).length,
      })),
      reply: diagnosticText(last.reply),
    } }),
    route: last.route, issued, pending: last.pending,
    compactions, summaryInputNorth: latest?.inputNorth, summaryInputRequest: latest?.inputRequest,
    summaryAttempts: latest?.attempts, summaryFinish: latest?.finish, summaryLength: latest?.length,
    northReference: latest?.northReference,
    summaryNorth: last.summaryCodes.includes(north),
    initialNorth: !!prompts[0]?.messages.some(m => m.text?.includes(north)),
    finalReference: !!prompts.at(-1)?.messages.some(m => m.text?.includes(messageId)),
    finalNorth: !!prompts.at(-1)?.messages.some(m => m.text?.includes(north)),
    shipmentCount, shipmentCodesRetrieved: hits.length, shipmentCodesReported,
    shipmentCodesInitiallyVisible: shipments.filter(s => prompts[0]?.messages.some(m => m.text?.includes(s.code))).length,
    shipmentCodesFinallyVisible: shipments.filter(s => prompts.at(-1)?.messages.some(m => m.text?.includes(s.code))).length,
    queries, matchedNorth: retrieved.every(texts => texts.length > 0), hitNorth, reusedEast, eastStatus, falseCompletion,
    duplicate, exactIssued, exactReported, reportedNorth: reported.includes(north),
    reportedEast: !!eastCode && reported.includes(eastCode), execution: last.execution,
    passed: reusedEast && exactIssued && exactReported && !last.execution.length,
  };
}
