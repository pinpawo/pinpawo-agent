import assert from 'node:assert/strict';
import { buildModel } from '../../../../services/host/src/agent/agentModels';
import { createDecisionEvalModel, readResolvedProfile } from '../scripts/decision-eval-model';

export const profileId = process.env.PROGRESS_PROFILE ?? 'deepseek-v4-flash';
assert.ok(profileId === 'deepseek-v4-flash' || profileId === 'deepseek-v4-flash-wasu');
export const modelName = profileId === 'deepseek-v4-flash' ? 'deepseek-flash' : 'deepseek-v4.1-flash';

export function subject() {
  const { model, metadata, method } = createDecisionEvalModel({ profileId, role: 'subject' });
  assert.equal(metadata.model, modelName);
  if (profileId === 'deepseek-v4-flash') assert.equal(metadata.endpointOrigin, 'https://api.deepseek.com');
  // Some gateways reserve the entire requested completion before admission.
  // Only the per-call output changes. Keep the graph's context and handoff
  // budgets on the unmodified Host profile.
  const output = Number(process.env.EVAL_OUTPUT_TOKENS ?? metadata.maxOutputTokens);
  assert.ok(Number.isSafeInteger(output) && output > 0 && metadata.maxOutputTokens && output <= metadata.maxOutputTokens);
  if (output === metadata.maxOutputTokens) return { model, metadata, output };
  const { config } = readResolvedProfile(profileId, process.env);
  const limited = buildModel({ ...config, maxOutputTokens: output, maxRetries: 0,
    structuredOutputMethod: method, timeoutMs: metadata.timeoutMs },
  metadata.temperature == null ? {} : { temperature: metadata.temperature });
  return { model: limited, metadata, output };
}
