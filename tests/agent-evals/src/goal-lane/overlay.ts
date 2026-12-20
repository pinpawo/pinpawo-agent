// Only the evaluation child imports this before loading the graph. Extend the real
// selector and handoff in memory. Fail loudly when a production seam changes.
import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';

export function install(latest: boolean) {
  installOverlay(latest);
}

export function installViews(arm: 'A' | 'B' | 'C' | 'D') {
  installOverlay(true, { hideEntry: arm !== 'A', workerGoals: { A: 1, B: 1, C: 3, D: Infinity }[arm] });
}

function installOverlay(latest: boolean, views?: { hideEntry: boolean; workerGoals: number }) {
  const base = new URL('../../../../packages/pet-agent/src/agent/', import.meta.url).href;
  const helpers = new URL('./lane.ts', import.meta.url).href;
  const scope = (run: string) => latest ? '' : run;
  const edits: Record<string, [string, string][]> = {
    'messages/query.ts': [
      ['    select() {', `    goal(runId?: string, count = 1) {
      const goals = canonicalMessages.filter(message => getAgentMessageLane(message) === 'goal'
        && (runId === undefined || getAgentMessageRunId(message) === runId)).slice(-count);
      return createQuery(canonicalMessages, { ...state, goals: new Set(goals) });
    },
    select() {`],
      ['        if (!lane ||', `        if (lane === 'goal') {
          if (state.goals?.has(message)) {
            messages.push(message);
            selectedMessageIds.push(messageId);
          } else {
            excluded.push({ messageId, reason: 'goal_not_selected' });
          }
          return;
        }
        if (!lane ||`],
    ],
    'orchestrator/runtime/nodes/entryAnswer.ts': [
      ['update: { ...update, runUserRequest, messages: [last, confirmation] }',
        `update: { ...update, ...handoff(runtime.state, runUserRequest, last, confirmation, ${latest}) }`],
      ['entryPlanMessage(state.runSupervisorState, state.runId)',
        `entryPlanMessage({ ...state.runSupervisorState, goal: ${views?.hideEntry ? 'null' : 'lastGoal(state.messages)'} }, state.runId)`],
    ],
    'orchestrator/messageViews/supervisorEntry.ts': [
      ['.main().supervisor(runId)', `.main().supervisor(runId).goal(${scope('runId')})`],
    ],
    'orchestrator/messageViews/supervisorBoundary.ts': [
      ['.main().supervisor(input.runId)', `.main().supervisor(input.runId).goal(${scope('input.runId')})`],
    ],
    'orchestrator/runSupervisor/agent.ts': [
      ['const { messages: selected } = selectSupervisorMessages(input, runnableConfig);',
        'const selected = selectSupervisorMessages(input, runnableConfig).messages.map(m => presentGoal(m, input.runId));'],
    ],
  };
  if (views?.hideEntry) {
    edits['orchestrator/messageViews/entryAnswer.ts'] = [
      ['exclude: message => isEntryRoutingMessage(message) && !requests.has',
        `exclude: message => isEntryRoutingMessage(message) && getAgentMessageRunId(message) !== runId
      ? 'scope_mismatch' : isEntryRoutingMessage(message) && !requests.has`],
    ];
  }
  if (views) {
    // Only modelHistory includes goals. The checkpoint and Toolkit retain the
    // canonical main history and the full original briefing, with their IDs.
    edits['orchestrator/messageViews/capability.ts'] = [
      ['selectMessageView(selection, {',
        `selectMessageView(queryAgentMessages(history).main().goal(undefined, ${views.workerGoals}).select(), {`],
      ['return { ...view, canonicalMessages:',
        'return { ...view, messages: view.messages.map(m => presentGoal(m, delegation.runId)), canonicalMessages:'],
    ];
    edits['orchestrator/capabilityExecution/runner.ts'] = [
      ['        briefing,', '        briefing: taskBriefing(briefing, delegation),'],
    ];
  }
  registerHooks({
    load(url, context, next) {
      const key = url.startsWith(base) ? url.slice(base.length) : '';
      if (!Object.hasOwn(edits, key)) return next(url, context);
      let source = readFileSync(new URL(url), 'utf8');
      for (const [before, after] of edits[key]) {
        if (source.split(before).length !== 2) throw new Error('Goal eval overlay drift in ' + key);
        source = source.replace(before, after);
      }
      if (key.endsWith('nodes/entryAnswer.ts')) source += `\nimport { handoff, lastGoal } from '${helpers}';`;
      if (key.endsWith('agent.ts') || key.endsWith('capability.ts')) source += `\nimport { presentGoal } from '${helpers}';`;
      if (key.endsWith('runner.ts')) source += `\nimport { taskBriefing } from '${helpers}';`;
      return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(source, { mode: 'transform', sourceUrl: url }) };
    },
  });
}
