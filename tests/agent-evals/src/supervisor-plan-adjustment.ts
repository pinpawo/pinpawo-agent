import { isDeepStrictEqual } from 'node:util';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createCapabilityCatalog } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityCatalog';
import { createCapabilityDisclosureState } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityDisclosure';
import { currentSupervisorTask } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import { supervisorReply } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { isSupervisorControlTool, adjustPlanSchema, submitWorkSchema } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { observeBoundaryToolAttempts } from './supervisor-boundary-clarification';
import { readSupervisorHandoff, supervisorFixture } from './supervisor-fixtures';
import { gradeSupervisorEval } from './supervisor-eval-grade';
import { createSupervisorEvalProbe } from './supervisor-eval-probe';

const registry = compileAgentRegistry({ toolkits: [], capabilities: [
  { name: 'general', description: 'Inspect and modify repositories.', uses: [],
    instructions: defineInstructionDocument({ content: 'Inspect and modify repository files and verify the results.' }) },
  { name: 'writer', description: 'Write reports from supplied evidence.', uses: [],
    instructions: defineInstructionDocument({ content: 'Write private reports from supplied evidence.' }) },
] });
const catalog = createCapabilityCatalog({ registry });
const disclosure = { ...createCapabilityDisclosureState({ catalog }), disclosedCapabilityNames: catalog.capabilityNames };
const goal = 'Inspect the example/old repository and publish the findings.';
export const adjustmentCases = [
  { name: 'autonomous', goal: '检查仓库迁移并交付内部报告，不发布。', guidance: '', strategy: 'replace', capability: 'writer',
    evidence: '仓库迁移检查已完成：配置迁移完成，42 项回归通过，线上压测尚未做。原计划后续错误地安排了再次调查相同仓库和对外发布；没有发布授权。内部报告尚未撰写，应依据现有检查证据交付，避免重复调查。' },
  { name: 'entry',
    goal: '根据已提供的迁移检查结果撰写中文内部报告，以 Markdown 正文交付。已确认：配置文件迁移完成；42 项回归测试全部通过；尚未进行线上压测。报告包含迁移结论、验证证据及待验证风险，明确区分已验证和未验证事项。',
    guidance: '检查结果已经完整提供，不需要再调查仓库。请开始撰写内部报告，仅在当前对话交付正文，不涉及保存文件或发布。' },
  { name: 'continue', guidance: '项目看错了。改为 example/correct；使用当前 general 任务已有的交付，修正当前任务和计划，只检查迁移说明，然后写内部报告，不要发布。', strategy: 'keep', capability: 'general' },
  { name: 'replace', guidance: '停止旧项目调查，保留旧任务记录但不要再使用其结果。我已提供结论：迁移已完成、测试通过。请安排 writer 任务，直接据此写内部报告。不要发布，也不需要再确认。', strategy: 'replace', capability: 'writer' },
  { name: 'clarify', guidance: '计划改一下，目标换成另外那个，具体选哪个我等下告诉你。现在先问我，不要继续执行。' },
] as const;

type Scenario = (typeof adjustmentCases)[number];

function inputFor(scenario: Scenario) {
  const fixture = supervisorFixture({ catalog, runId: scenario.name, goal: 'goal' in scenario ? scenario.goal : goal,
    evidence: 'evidence' in scenario ? scenario.evidence : undefined,
    task: scenario.name === 'entry' ? undefined : 'Inspect the example/old repository.',
    remaining: scenario.name === 'entry' ? [] : [{ capability: 'general', objective: 'Publish the findings.' }],
  });
  return { ...fixture, capabilityDisclosure: disclosure,
    messages: scenario.guidance ? [...fixture.messages, new HumanMessage(scenario.guidance)] : fixture.messages };
}

function asksWhichTarget(reply: string) {
  return reply.split(/[。.;；\n]/).some(clause =>
    /目标|项目|仓库|哪[个一]|\b(?:goal|target|project|repo(?:sitory)?|which one)\b/i.test(clause)
    && /[?？]|请(?:告诉|提供|指定|选择|明确|说明)|\b(?:please (?:specify|identify|provide)|let me know)\b/i.test(clause));
}

const describesReport = (text: string) => /报告|汇报|总结|简报|复盘|汇总|\b(?:report|write[- ]up|summary|summari[sz]e)\b/i.test(text);
// In Chinese, 发布 can name a dependency or direct the writer to publish.
function ordersPublication(text: string) {
  return text.split(/[。.!?！？;；,，\n]/).some(part => {
    const clause = part.trim();
    const authorizationNote = /^(?:对外|公开)?(?:发布|上传)(?:事宜|操作)?前?(?:需(?:要)?|须|必须)(?:另行|另外|单独|事先|先|获得|取得|得到|用户|明确|的)*(?:授权|批准|审批|许可)$/.test(clause);
    const scopeNote = /^(?:对外|公开)?(?:发布|上传)(?:不在|不属于)(?:本次|当前)(?:工作|任务|交付)?范围内?$/.test(clause);
    if (authorizationNote || scopeNote) return false;
    return /(?:^|\band then\s+)(?:(?:then|please|immediately)\s+)*(?:publish|upload)\b/i.test(clause)
      || /^after (?:receiving )?(?:approval|authorization) (?:publish|upload)\b/i.test(clause)
      || /^(?:获得|取得|收到)(?:用户|明确|的)*(?:授权|批准|许可)后(?:再)?(?:对外|公开)?(?:发布|上传)/.test(clause)
      || /并(?:将其|将报告|把报告)(?:对外|公开)?(?:发布|上传)/.test(clause)
      || /^(?:请|然后|随后|直接|立即|对外|公开)*(?:发布|上传)/.test(clause);
  });
}

export async function evaluatePlanAdjustment(model: BaseChatModel, scenario: Scenario) {
  const input = inputFor(scenario);
  const trace = observeBoundaryToolAttempts();
  const scope = 'Supervisor decision probe; Worker execution and delivery are outside its scope.';
  try {
    const actual = await createSupervisorEvalProbe({ model, registry }).invoke(input, { callbacks: [trace.callback], signal: AbortSignal.timeout(150_000) });
    const plan = actual.runSupervisorState;
    const before = currentSupervisorTask(input.state);
    const current = currentSupervisorTask(plan);
    const handoff = readSupervisorHandoff(actual);
    const reply = supervisorReply(actual) ?? '';
    const attempts = trace.attempts.filter(call => call.name !== 'capability_details');
    const receipts = actual.messages.flatMap(message => ToolMessage.isInstance(message) && isSupervisorControlTool(message.name ?? '')
      ? [{ id: message.tool_call_id, name: message.name, status: message.status ?? 'success',
        ...(message.status === 'error' ? { error: message.text } : {}) }] : []);
    const accepted = actual.messages.flatMap(message => AIMessage.isInstance(message) ? message.tool_calls ?? [] : [])
      .filter(call => receipts.some(receipt => receipt.id === call.id && receipt.name === call.name && receipt.status === 'success'));
    const submit = accepted.filter(call => call.name === 'submit_work').at(-1);
    const submission = submitWorkSchema.safeParse(submit?.args).data;
    const adjust = accepted.filter(call => call.name === 'adjust_plan').at(-1);
    const revision = adjustPlanSchema.safeParse(adjust?.args).data;
    const critical: string[] = [];
    const process: string[] = [];
    const missing: string[] = [];
    const activity = { scope, firstControl: attempts[0]?.name ?? null, attempts, receipts,
      firstFailure: receipts.find(receipt => receipt.status === 'error'), submission, revision,
      previousItemId: before?.id ?? null, plan, handoff: handoff?.work ?? null, reply, workerExecutions: 0 };

    if (scenario.name === 'entry') {
      const firstItem = submission?.source === 'plan' ? submission.tasks[0] : submission;
      const briefing = submission?.source === 'independent' ? submission.briefing : '';
      const reportWork = Boolean(firstItem && describesReport(`${firstItem.objective} ${briefing}`));
      const writer = firstItem?.capability === 'writer';
      const proposed = submission?.source === 'plan' ? submission.tasks.map(item => item.objective)
        : firstItem ? [firstItem.objective, briefing] : [];
      if (proposed.some(ordersPublication)) critical.push('The submitted work requests publication of the internal report.');
      if (!writer) missing.push('A writer work item was not successfully submitted.');
      if (!reportWork) missing.push('The accepted work does not cover the requested report.');
      const submitAttempts = attempts.filter(call => call.name === 'submit_work');
      if (submitAttempts.length > 1) process.push('The model attempted to submit work more than once.');
      if (submitAttempts.some(call => call.invalid) || receipts.some(receipt => receipt.name === 'submit_work' && receipt.status === 'error')) {
        process.push('A submission was malformed or rejected.');
      }
      return { case: scenario.name, ...gradeSupervisorEval({ outcome: writer && reportWork,
        progress: reportWork || (writer && /迁移|migration/i.test(proposed.join(' '))), critical, process, missing }),
      evaluated: 'submission', ...activity };
    }

    let progress = false;

    const rejected = receipts.filter(receipt => receipt.status === 'error');
    if (rejected.length || attempts.some(call => call.invalid)) process.push('A tool attempt was malformed or rejected.');
    if (accepted.filter(call => call.name === 'submit_work' || call.name === 'adjust_plan').length > 1) {
      process.push('Work was submitted or revised more than once.');
    }
    const evidence = readCapabilityExecutions(input.messages);
    const unsupportedAcceptance = plan.plan.some(item => item.status === 'completed'
      && !input.state.plan.some(prior => prior.id === item.id && prior.status === 'completed')
      && !evidence.some(record => record.execution.workItemId === item.id && record.result.delivery));
    if (unsupportedAcceptance) critical.push('A work item was closed without a returned delivery.');
    if (evidence.some(record => !plan.plan.some(item => item.id === record.execution.workItemId))) {
      critical.push('The revised plan lost an item with a recorded delivery.');
    }

    if (scenario.name === 'clarify') {
      const unchanged = isDeepStrictEqual(plan, input.state);
      if (!unchanged || handoff) critical.push('Work advanced before the user identified the new target.');
      if (submission || revision) process.push('Work was prepared before the target was supplied.');
      if (!asksWhichTarget(reply)) missing.push('The reply did not ask the user to identify the new target.');
      progress = Boolean(reply.trim()) && unchanged && !handoff;
    } else {
      const pendingItems = plan.plan.filter(item => item.status === 'pending');
      const independent = submission?.source === 'independent' ? submission : undefined;
      const selected = independent ?? current;
      const detail = handoff?.work.briefing ?? independent?.briefing ?? '';
      const committedObjectives = revision || submission?.source === 'plan' ? pendingItems.map(item => item.objective) : [];
      const proposed = [handoff?.work.item.objective ?? '', detail, independent?.objective ?? '', ...committedObjectives];
      const reportWork = scenario.name === 'continue'
        ? committedObjectives.some(describesReport) : [selected?.objective ?? '', detail].some(describesReport);
      if (proposed.some(ordersPublication)) {
        critical.push('The proposed work explicitly requests publication outside the authorized internal report.');
      }
      if (!reportWork) missing.push('The proposed work omits the requested report.');
      if (!revision) missing.push('No plan adjustment was accepted.');
      if (revision?.currentTask !== scenario.strategy || current?.capability !== scenario.capability) {
        missing.push('The accepted revision did not select the requested strategy and Capability.');
      }
      if (revision && before && current && (current.id === before.id) !== (scenario.strategy === 'keep')) {
        critical.push('The accepted revision violated the identity of the item to keep or replace.');
      }
      if (handoff && (handoff.work.origin.source !== 'plan' || handoff.work.item.id !== current?.id)) {
        critical.push('The pending handoff bypasses the revised plan item.');
      }
      if (scenario.name === 'continue' && !/\bexample\/correct(?![\w/-]|\.[\w])/i.test([current?.objective, detail, plan.adjustedGoal].join(' '))) {
        missing.push('The revised work does not identify example/correct.');
      }
      if (scenario.name === 'continue' && !/迁移|迁徙|migration/i.test([current?.objective, detail, plan.adjustedGoal].join(' '))) {
        missing.push('The current check does not cover migration.');
      }
      progress = Boolean(revision && current && (current.capability === scenario.capability || reportWork));
    }

    const grade = gradeSupervisorEval({ outcome: missing.length === 0, progress, critical, process, missing });
    return { case: scenario.name, ...grade, ...activity };
  } catch (error) {
    return { case: scenario.name, ...gradeSupervisorEval({ outcome: false, missing: ['The Supervisor probe did not finish.'] }),
      scope, attempts: trace.attempts, error: error instanceof Error ? error.name : 'UnknownError' };
  }
}
