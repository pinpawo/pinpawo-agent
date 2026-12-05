import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createDecisionEvalModel } from './scripts/decision-eval-model';
import { adjustmentCases, evaluatePlanAdjustment } from './supervisor-plan-adjustment';

const configPath = process.env.PROMPT_EVAL_CONFIG_PATH ?? join(homedir(), '.pinpawo', 'config.json');
const profileId = process.env.PROMPT_EVAL_PROFILE_ID
  ?? (JSON.parse(readFileSync(configPath, 'utf8')) as { models: { defaultProfileId: string } }).models.defaultProfileId;
const subject = createDecisionEvalModel({ profileId, role: 'subject' });
const selected = new Set(process.env.EVAL_CASES?.split(',').filter(Boolean) ?? []);
assert.ok([...selected].every(name => adjustmentCases.some(scenario => scenario.name === name)), 'Unknown EVAL_CASES entry.');
let failures = 0;
for (const scenario of adjustmentCases.filter(({ name }) => selected.size === 0 || selected.has(name))) {
  const result = await evaluatePlanAdjustment(subject.model, scenario);
  console.log(JSON.stringify(result));
  if (!result.passed) failures++;
}
process.exitCode = failures ? 1 : 0;
