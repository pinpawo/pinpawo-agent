// Loaded in one eval subprocess per arm. A uses the checkout unchanged.
import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';

const arm = process.env.PROGRESS_ARM ?? 'A';
if (!/^[ABCD]$/.test(arm)) throw new Error('Unknown worker progress arm');
const adapter = JSON.stringify(new URL('./progress.ts', import.meta.url).href);
const changes: Record<string, [string, string][]> = {
  // Consume the existing short-lived Worker views exactly once and share them
  // with query_agent_messages. Only the Supervisor's input copy gets notes.
  '/runSupervisor/agent.ts': [
    ['export function createRunSupervisorAgent', `import { takeDeliveredViews } from '../messageViews/workerRecords';
import { projectProgress } from ${adapter};
export function createRunSupervisorAgent`],
    ['const { messages: selected } = selectSupervisorMessages(input, runnableConfig);',
      `const { messages } = selectSupervisorMessages(input, runnableConfig);
      const views = takeDeliveredViews(input.messages, input.runId);
      const selected = input.mode === 'boundary' ? projectProgress(messages, views, '${arm}') : messages;`],
    ['createSupervisorWorkTools(input,', 'createSupervisorWorkTools({ ...input, views },'],
  ],
  '/runSupervisor/tools/queryAgentMessages.ts': [
    ['const views = takeDeliveredViews(', 'const views = input.views ?? takeDeliveredViews('],
  ],
};
if (arm === 'C') {
  changes['/subagent/prompts/templates/governing.prompt.ts'] = [
    ["  '## Execution result',", `  '## Execution result',
  '- When you make an important discovery or reach an interim conclusion, you can briefly share your current understanding.',`],
  ];
}
if (arm === 'D') {
  changes['/capabilityExecution/runner.ts'] = [
    ['export function createCapabilityExecutor', `import { progressTool } from ${adapter};
export function createCapabilityExecutor`],
    ['tools: usedResolvedToolkitExecution.tools,', 'tools: [...usedResolvedToolkitExecution.tools, progressTool],'],
  ];
}

registerHooks({
  resolve(name, context, next) {
    if (name === '@pinpawo/pet-agent') {
      return { url: new URL('../../../../packages/pet-agent/src/index.ts', import.meta.url).href, shortCircuit: true };
    }
    return next(name, context);
  },
  load(url, context, next) {
    if (arm === 'A' || !url.includes('/packages/pet-agent/src/')) return next(url, context);
    const file = Object.keys(changes).find(path => url.endsWith(path));
    if (!file) return next(url, context);
    let source = readFileSync(new URL(url), 'utf8');
    for (const [from, to] of changes[file]) {
      if (source.split(from).length !== 2) throw new Error('Expected exactly one match in ' + file + ' for ' + from);
      source = source.replace(from, to);
    }
    return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(source) };
  },
});
