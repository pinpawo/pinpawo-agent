import { AIMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { open } from 'node:fs/promises';
import { z } from 'zod';
import { buildLocalModelProfileRegistry } from '../../../services/host/src/config/llmConfig';
import { buildModel, incompleteToolResponse } from '../../../services/host/src/agent/agentModels';
import { createPetHead, isHeadAddressed } from '../../../packages/studio/src/host/petHead';
import { createHeadModel } from '../../../packages/studio/src/host/petHeadModel';
import { headDispatchMessages } from '../../../packages/studio/src/host/petHeadPrompts';
import { actions } from '../src/head-eval/stopDecisionCases';
import { handoffCases, scoreHandoff, type HandoffDecision } from '../src/head-eval/handoffCases';

for (const key of ['LANGCHAIN_TRACING', 'LANGCHAIN_TRACING_V2', 'LANGSMITH_TRACING', 'LANGSMITH_TRACING_V2', 'LANGFUSE_TRACING_ENABLED']) process.env[key] = 'false';
const schema = z.object({ action: z.enum(actions), sourceMessageId: z.string().nullable() }).strict();
const candidate = tool(() => '', { name: 'record_head_decision',
  description: 'Record a candidate action and the public source message ID (only for stopping); no action is executed.', schema });

async function main() {
  const [flag, profile, output, ...rest] = process.argv.slice(2);
  if (flag !== '--live' || !profile || !/^[\w.-]{1,80}$/.test(profile) || !output || rest.length) throw new Error('invalid-arguments');
  const f = await open(output, 'wx', 0o600);
  try {
    const config = buildLocalModelProfileRegistry().resolve(profile);
    if (config.apiKey && (profile.includes(config.apiKey) || config.model.includes(config.apiKey))) throw new Error('unsafe-label');
    const make = () => buildModel({ ...config, maxRetries: 0 }, { preferDeterministic: true, streaming: false });
    const relevanceModel = createHeadModel(() => ({
      profileId: profile, model: config.model, baseUrl: config.baseUrl, apiKey: config.apiKey,
      structuredOutputMethod: config.structuredOutputMethod ?? 'jsonMode', createChatModel: make,
    }));
    const llm = make();
    if (!llm.bindTools) throw new Error('no-tools');
    const responder = llm.bindTools([candidate], { tool_choice: 'auto' });
    const rows = [];
    for (const entry of handoffCases) {
      let relevant: boolean | undefined = isHeadAddressed(entry.input) ? true : undefined;
      let visited = false;
      let choice: HandoffDecision | undefined;
      let error: string | undefined;
      const head = createPetHead({
        pet: entry.input.pet, description: entry.input.description,
        channel: {
          subscribe: () => () => {}, readContext: async () => { visited = true; return entry.input.context; },
          readBoundSessionId: async () => entry.active.sessionId,
          dispatch: async () => { throw new Error('noop-only'); }, reply: async () => {},
        },
        readExecution: () => ({ active: { ...entry.active, enqueuedAt: entry.input.message.occurredAt,
          scope: { namespace: 'channel', id: entry.active.scopeId } }, queued: [], recent: [] }),
        chooseRoute: relevanceModel.chooseRoute,
        onDiagnostic: event => { relevant = event.outcome === 'error' ? undefined : event.outcome === 'related'; },
        chooseResponse: async (input, signal) => {
          const messages = headDispatchMessages(input);
          messages[0]![1] += ' For this candidate, distinguish reply (or no action), normal submit, stop only, and stop_then_submit. Resolve what to stop from the explicit reply or mention and the nearby task context. Recency helps only without a clearer reference. If work is already running and should continue unchanged, do not submit it again. Use the public source message ID for the task to stop; do not guess an ID. Record the intent only.';
          const answer = await responder.invoke(messages, { signal });
          const call = answer.tool_calls?.[0];
          const parsed = schema.safeParse(call?.args);
          if (incompleteToolResponse(answer) || answer.tool_calls?.length !== 1 || call?.name !== candidate.name
            || answer.invalid_tool_calls?.length || !parsed.success) throw new Error('invalid-candidate');
          choice = parsed.data;
          return new AIMessage('');
        },
      });
      try {
        await head(entry.input.message, AbortSignal.timeout(35_000));
        if (!visited) relevant = false; // built-in filtering, before any model call
      } catch { error = 'invalid-or-unavailable'; }
      rows.push({ id: entry.id, expected: entry.expected, observed: { relevant, choice }, error, score: scoreHandoff(entry, { relevant, choice }) });
    }
    const summary = { total: rows.length, relevance: rows.filter(x => x.score.relevance).length,
      recordedSecondStage: rows.filter(x => x.score.forwarded).length,
      action: rows.filter(x => x.score.action === true).length, actionTotal: rows.filter(x => x.score.action !== null).length,
      target: rows.filter(x => x.score.target === true).length, targetTotal: rows.filter(x => x.score.target !== null).length,
      errors: rows.filter(x => x.error).length, complete: rows.filter(x => x.score.pass && !x.error).length };
    const report = { suite: 'head-dispatch-handoff-v1', profile, model: config.model, summary, rows };
    await f.writeFile(JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ summary, failing: rows.filter(x => !x.score.pass || x.error).map(x => ({ id: x.id, score: x.score, error: x.error })) }));
    if (summary.complete !== summary.total) process.exitCode = 1;
  } finally { await f.close(); }
}
main().catch(() => { console.error('Unable to run handoff eval; check arguments and profile.'); process.exitCode = 1; });
