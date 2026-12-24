// Only this isolated eval process uses the substitutions. All arms load the
// same checkout, including imports from the Host. No source is written back.
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { readFileSync } from 'node:fs';

const mode = process.env.EVIDENCE_LANE ?? '0';
if (!/^[0-3]$/.test(mode)) throw new Error('Unknown evidence eval arm');
const noteArm = process.env.NOTE_LANE;
if (noteArm !== undefined && !/^[A-D]$/.test(noteArm)) throw new Error('Unknown progress eval arm');
const batchArm = process.env.BATCH_LANE;
if (batchArm !== undefined && (!/^[A-C]$/.test(batchArm) || noteArm || process.env.EVIDENCE_LANE !== undefined)) {
  throw new Error('Set BATCH_LANE=A, B or C without NOTE_LANE or EVIDENCE_LANE');
}
const lane = batchArm ? batchArm !== 'A' : noteArm ? noteArm !== 'A' : mode !== '0';
const batches = JSON.stringify(new URL('./batches.ts', import.meta.url).href);
const notes = JSON.stringify(new URL('./notes.ts', import.meta.url).href);
const collector = JSON.stringify(new URL('./collection.ts', import.meta.url).href);
const adapter = JSON.stringify(new URL('./publication.ts', import.meta.url).href);
const changes: Record<string, [string | RegExp, string][]> = {
  '/runtime/graph.ts': [
    ["import { withWorkerViews } from '../messageViews/workerRecords';", ''],
    [/withWorkerViews\(async \(\) => (root\.(?:invoke|stream)\(await prepareInput\(input, options\), options\))\)/g, '$1'],
    ['const invoke: typeof root.invoke = (input', 'const invoke: typeof root.invoke = async (input'],
    ['const stream: typeof root.stream = (input', 'const stream: typeof root.stream = async (input'],
  ],
  '/subagent/continuation.ts': [
    ["import { recordWorkerView } from '../agent/orchestrator/messageViews/workerRecords';", ''],
    [/    visibleMessages: createMiddleware\(\{[\s\S]*?\n    \}\),/, ''],
  ],
  '/subagent/createSubagent.ts': [
    ['...(continuation ? [continuation.visibleMessages] : []),', ''],
  ],
  '/capabilityExecution/runner.ts': batchArm === 'C' ? [
    ['export function createCapabilityExecutor', 'import { publishBatches } from ' + batches + ';\nexport function createCapabilityExecutor'],
    ['      delivery,', '      delivery, publishedProgress: delivery ? publishBatches(result.messages, scope) : [],'],
  ] : noteArm || batchArm === 'B' ? [
    ['export function createCapabilityExecutor', 'import { publishNotes } from ' + notes + ';\nexport function createCapabilityExecutor'],
    ['      delivery,', `      delivery, publishedProgress: delivery ? publishNotes(result.messages, scope, ${noteArm ? 'BCD'.indexOf(noteArm) : 1}) : [],`],
  ] : mode === '2' || mode === '3' ? [
    ['export function createCapabilityExecutor', 'import { collection, collected } from ' + collector + ';\nexport function createCapabilityExecutor'],
    ['const toolkitList = [...input.capability.toolkits];',
      `const toolkitList = [...input.capability.toolkits, collection(scope, ${mode === '3'})];`],
    ['      delivery,', '      delivery, publishedEvidence: delivery ? collected(result.state, scope) : [],'],
  ] : [
    ['export function createCapabilityExecutor', 'import { publicationTool, published } from ' + adapter + ';\nexport function createCapabilityExecutor'],
    ['tools: usedResolvedToolkitExecution.tools,', 'tools: [...usedResolvedToolkitExecution.tools, publicationTool(scope)],'],
    ['      delivery,', '      delivery, publishedEvidence: delivery ? published(result.messages, scope) : [],'],
  ],
  '/runtime/executeSelectedWorkTool.ts': [
    ['export function createExecuteSelectedWorkTool', 'import { boundary, evidenceMessages } from ' + adapter + ';\nexport function createExecuteSelectedWorkTool'],
    ['const sessionToolAuthorizations =', `const evidence = evidenceMessages(execution, input, boundary(workdir, registry.authorizationGeneration));
    const sessionToolAuthorizations =`],
    ['runtime.config, sessionToolAuthorizations);', 'runtime.config, sessionToolAuthorizations, evidence);'],
    ['messages: [result, ...(stop', 'messages: [result, ...evidence, ...(stop'],
  ],
  '/runtime/parallelDelegations.ts': [
    ['grants?: SessionToolAuthorizationState)', 'grants?: SessionToolAuthorizationState, evidence = [])'],
    ['messages: [request, result],', 'messages: [request, result, ...evidence],'],
  ],
  '/messages/query.ts': [
    ['    main() {', `    evidence(accept) {
      return createQuery(canonicalMessages, { ...state, evidence: accept });
    },
    main() {`],
    ['const lane = getAgentMessageLane(message);', `const lane = getAgentMessageLane(message);
        if (lane === 'evidence') {
          if (state.evidence?.(message)) {
            messages.push(message);
            selectedMessageIds.push(messageId);
          } else {
            excluded.push({ messageId, reason: state.evidence ? 'scope_mismatch' : 'evidence_not_selected' });
          }
          return;
        }`],
  ],
  '/runtime/nodes/runSupervisor.ts': [
    ['export function createRunSupervisorNode', 'import { boundary } from ' + adapter + ';\nexport function createRunSupervisorNode'],
    ['...input, remainingDelegations:', `...input,
      owner: boundary(getAgentRuntimeContext(runnableConfig).workdir, getInvokeRegistry(runnableConfig).authorizationGeneration),
      remainingDelegations:`],
  ],
  '/runSupervisor/tools/delegateCapabilityTool.ts': [
    ['...createHistoryTools(input)', '...createHistoryTools(input, queue)'],
  ],
  '/runSupervisor/tools/queryAgentMessages.ts': [
    [/import \{ AIMessage,[\s\S]*?export function createHistoryTools/, `import { history } from ${adapter};
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
export const QUERY_AGENT_MESSAGES = 'query_agent_messages';
export function createHistoryTools`],
    ["'messages' | 'runId'>)", "'messages' | 'runId'>, queue)"],
    ['const views = takeDeliveredViews(input.messages, input.runId);', 'const read = history(input, queue);'],
    ['if (!views.length)', 'if (!read)'],
    [/const tool_records = views.flatMap[\s\S]*?\);/, "const tool_records = read(delegation_id, detail === 'full');"],
    [/After delegate_capability returns,[^']+/, 'Inspect evidence published with deliveries on these work items. Records may be incomplete. Cannot rerun work or check live state.'],
  ],
  '/agent/runAgent.ts': [
    ['export async function runAgent(', 'import { withoutEvidence } from ' + adapter + ';\nexport async function runAgent('],
    ['const messages = (result as { messages?: BaseMessage[] }).messages ?? [];',
      'const messages = withoutEvidence((result as { messages?: BaseMessage[] }).messages ?? []);'],
  ],
};

registerHooks({
  resolve(name, context, next) {
    if (name === '@pinpawo/pet-agent') {
      return { url: new URL('../../../../packages/pet-agent/src/index.ts', import.meta.url).href, shortCircuit: true };
    }
    return next(name, context);
  },
  load(url, context, next) {
    if (!lane || !url.includes('/packages/pet-agent/src/')) return next(url, context);
    if (url.endsWith('/messageViews/workerRecords.ts')) throw new Error('Unexpected temporary Worker storage');
    const file = Object.keys(changes).find(path => url.endsWith(path));
    if (!file) return next(url, context);
    let source = readFileSync(new URL(url), 'utf8');
    for (const [from, to] of changes[file]) {
      const nextSource = source.replace(from, to);
      if (source === nextSource) throw new Error('Eval substitution no longer applies in ' + file + ' at ' + from);
      source = nextSource;
    }
    return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(source) };
  },
});
