// From tests/agent-evals: node --import tsx/esm src/evidence-lane/recovery.eval.ts --variants terms
// --worker live uses the subject for the final Worker as well as Entry and Supervisor.
// --ten-deliveries puts ten distinct north receipts before the 24 visitors.
import { parseArgs } from 'node:util';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const { values } = parseArgs({ options: {
  list: { type: 'boolean' }, cases: { type: 'string' }, variants: { type: 'string' },
  'long-delivery': { type: 'boolean', default: false },
  'paged-delivery': { type: 'boolean', default: false },
  'ten-deliveries': { type: 'boolean', default: false },
  diagnose: { type: 'boolean', default: false },
  'whole-queue': { type: 'boolean', default: false },
  worker: { type: 'string', default: 'issuer' }, seed: { type: 'string', default: 'pr1198-waiting' },
} });

// The ordinary command loads the unmodified graph without any eval hooks.
const comparison = values['whole-queue'] ? await import('./whole-queue-hooks') : undefined;
const { runRecovery, scenarios, variants } = await import('./recovery');
const scope = comparison ? 'wholeQueue' : 'production';

function select<T extends string>(all: readonly T[], names?: string) {
  if (!names) return all;
  const requested = names.split(',');
  const chosen = all.filter(key => requested.includes(key));
  if (chosen.length !== requested.length) throw new Error('Unknown or repeated selection. Use --list.');
  return chosen;
}

const selected = select(scenarios, values.cases);
const arms = select(variants, values.variants);
if ([values['long-delivery'], values['paged-delivery'], values['ten-deliveries']].filter(Boolean).length > 1) {
  throw new Error('Choose one delivery scenario.');
}
const longDelivery = values['ten-deliveries'] ? 'batch' : values['paged-delivery'] ? 'paged' : values['long-delivery'];
const repeats = Number(process.env.PROMPT_EVAL_REPEATS ?? '1');
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('Expected 1–10 repeats.');
if (!['issuer', 'live'].includes(values.worker)) throw new Error('Choose --worker issuer or live.');
if (values.list) {
  console.log(JSON.stringify({ scenarios: selected, variants: arms, scope, repeats, worker: values.worker, longDelivery }));
  process.exit(0);
}

// Match the original experiment's per-call limit without changing the Host profile.
process.env.PROGRESS_PROFILE = process.env.PROMPT_EVAL_PROFILE_ID ?? 'deepseek-v4-flash';
process.env.EVAL_OUTPUT_TOKENS ??= '4096';
const { subject } = await import('../worker-progress/subject');
const { model, metadata, output } = subject();
console.log(JSON.stringify({ model: metadata.model, fingerprint: metadata.fingerprint,
  maxOutputTokens: output, worker: values.worker }));
let errors = 0, passed = 0;
for (let repeat = 1; repeat <= repeats; repeat++) {
  for (const variant of arms) for (const name of selected) {
    try {
      const run = () => runRecovery({ name, variant, model, seed: values.seed, longDelivery, diagnose: values.diagnose,
        worker: values.worker === 'live' ? model : undefined });
      const row = await (comparison ? comparison.wholeQueue.run(true, run) : run());
      console.log(JSON.stringify({ scope, repeat, ...row }));
      if (row.passed) passed++;
    } catch (error) {
      // Provider messages may include sensitive request details.
      const message = error instanceof Error ? error.message : '';
      const stage = message.startsWith('Context compaction produced an empty') ? 'empty-summary'
        : message.startsWith('Context compaction produced') ? 'compaction'
        : message.startsWith('Expected one summary') || message.startsWith('Unexpected summary') ? 'summary-observation'
        : message.startsWith('Unexpected recovery setup') ? 'prefix' : undefined;
      console.log(JSON.stringify({ scope, name, variant, repeat, stage, error: error instanceof Error ? error.name : 'UnknownError' }));
      errors++;
    }
  }
}
const total = repeats * arms.length * selected.length;
console.log(JSON.stringify({ total, errors, passed }));
process.exitCode = errors ? 2 : passed === total ? 0 : 1;
