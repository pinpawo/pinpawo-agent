import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createDecisionEvalModel } from './scripts/decision-eval-model';
import { deliveryCases, deliveryFixture, deliveryGroups, evaluateDelivery, needsLiveSample } from './worker-deliveries';

const repeats = Number(process.env.PROMPT_EVAL_REPEATS ?? 1);
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('Expected 1–10 repeats');
const [flag, ...extra] = process.argv.slice(2);
const noLookup = flag === '--no-lookup';
if (extra.length || (flag && !noLookup)) throw new Error('Expected --no-lookup or no arguments');
const eligible = deliveryCases.filter(name => !noLookup || !needsLiveSample(name));
const selected = new Set(process.env.EVAL_CASES?.split(',').map(s => s.trim()) ?? eligible);
const cases = eligible.filter(name => selected.has(name));
if (!cases.length || cases.length !== selected.size) throw new Error(`Expected cases from ${eligible.join(', ')}`);
const config = process.env.PROMPT_EVAL_CONFIG_PATH ?? join(homedir(), '.pinpawo', 'config.json');
const profileId = process.env.PROMPT_EVAL_PROFILE_ID ?? JSON.parse(readFileSync(config, 'utf8')).models.defaultProfileId;
const { model, metadata } = createDecisionEvalModel({ profileId, role: 'subject' });
console.log(JSON.stringify({ suite: 'worker-deliveries', model: metadata.model, fingerprint: metadata.fingerprint,
  temperature: metadata.temperature, cases, repeats, noLookup }));

const rows: Awaited<ReturnType<typeof evaluateDelivery>>[] = [];
let ungraded = 0;
async function compare(scenario: typeof cases[number], repeat: number) {
  const fixture = deliveryFixture(scenario);
  const batch = await Promise.all(deliveryGroups.map(group => evaluateDelivery(model, fixture, group, noLookup)));
  const paired = batch.every(r => r.passed !== null && r.view && r.inputHash === batch[0].inputHash);
  for (const { inputHash, ...row } of batch) {
    console.log(JSON.stringify({ repeat, scenario, paired, ...row }));
  }
  if (paired) rows.push(...batch);
  else ungraded++;
}

for (let repeat = 1; repeat <= repeats; repeat++) {
  for (let i = 0; i < cases.length; i += 2) {
    await Promise.all(cases.slice(i, i + 2).map(name => compare(name, repeat)));
  }
}
for (const group of deliveryGroups) {
  const arm = rows.filter(r => r.passed !== null).filter(r => r.group === group);
  const tokens = arm.flatMap(r => r.inputTokens == null ? [] : [r.inputTokens]);
  console.log(JSON.stringify({ summary: group, scored: arm.length, ungraded,
    passed: arm.filter(r => r.passed).length, exact: arm.filter(r => r.exact).length,
    correctActions: arm.filter(r => r.action).length, wrongSource: arm.filter(r => r.wrongSource).length,
    evidence: arm.filter(r => r.evidence).length, evidenceCases: arm.filter(r => r.evidence != null).length,
    meanInputTokens: tokens.length ? Math.round(tokens.reduce((a, b) => a + b, 0) / tokens.length) : null }));
}
process.exitCode = ungraded ? 2 : rows.some(r => !r.passed) ? 1 : 0;
