import { open } from 'node:fs/promises';
import { buildLocalModelProfileRegistry } from '../../../services/host/src/config/llmConfig';
import { buildModel } from '../../../services/host/src/agent/agentModels';
import { createPetHead, isHeadAddressed } from '../../../packages/studio/src/host/petHead';
import { createHeadModel, parseHeadCalls } from '../../../packages/studio/src/host/petHeadModel';
import { handoffCases, scoreHandoff, type HandoffDecision } from '../src/head-eval/handoffCases';

for (const key of ['LANGCHAIN_TRACING', 'LANGCHAIN_TRACING_V2', 'LANGSMITH_TRACING', 'LANGSMITH_TRACING_V2', 'LANGFUSE_TRACING_ENABLED']) process.env[key] = 'false';

async function main() {
  const [flag, profile, output, ...rest] = process.argv.slice(2);
  if (flag !== '--live' || !profile || !/^[\w.-]{1,80}$/.test(profile) || !output || rest.length) throw new Error('invalid-arguments');
  const f = await open(output, 'wx', 0o600);
  try {
    const config = buildLocalModelProfileRegistry().resolve(profile);
    if (config.apiKey && (profile.includes(config.apiKey) || config.model.includes(config.apiKey))) throw new Error('unsafe-label');
    const make = () => buildModel({ ...config, maxRetries: 0 }, { preferDeterministic: true, streaming: false });
    const model = createHeadModel(() => ({
      profileId: profile, model: config.model, baseUrl: config.baseUrl, apiKey: config.apiKey,
      structuredOutputMethod: config.structuredOutputMethod ?? 'jsonMode', createChatModel: make,
    }));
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
          stop: async () => {}, dispatch: async () => {}, reply: async () => {},
        },
        readExecution: () => ({ active: { ...entry.active, enqueuedAt: entry.input.message.occurredAt,
          scope: { namespace: 'channel', id: entry.active.scopeId } }, queued: [], recent: [] }),
        chooseRoute: model.chooseRoute,
        onDiagnostic: event => { relevant = event.outcome === 'error' ? undefined : event.outcome === 'related'; },
        chooseResponse: async (input, signal) => {
          const answer = await model.chooseResponse(input, signal);
          const calls = parseHeadCalls(input, answer);
          if (calls.readSession || !answer.tool_calls?.length) throw new Error('invalid-candidate');
          choice = { stop: !!calls.stop, submit: !!calls.response?.shouldDispatch, sourceMessageId: calls.stop?.sourceMessageId ?? null };
          return answer;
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
    const report = { suite: 'head-dispatch-handoff-v2', profile, model: config.model, summary, rows };
    await f.writeFile(JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ summary, failing: rows.filter(x => !x.score.pass || x.error).map(x => ({ id: x.id, score: x.score, error: x.error })) }));
    if (summary.complete !== summary.total) process.exitCode = 1;
  } finally { await f.close(); }
}
main().catch(() => { console.error('Unable to run handoff eval; check arguments and profile.'); process.exitCode = 1; });
