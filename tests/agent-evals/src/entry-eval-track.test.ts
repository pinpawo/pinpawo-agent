import assert from 'node:assert/strict';
import test from 'node:test';
import { selectPromptEvalScenarios } from './scripts/run-decision-stability.eval.ts';

test('Channel Entry cases run separately and never enter Pet Agent Entry scores', () => {
  const env = { PROMPT_EVAL_DEFAULT_TARGETS: 'entry_answer' };
  const pet = selectPromptEvalScenarios(env);
  const studio = selectPromptEvalScenarios({ ...env, PROMPT_EVAL_TRACK: 'studio-channel' });
  assert.equal(pet.track, 'pet-agent');
  assert.ok(pet.scenarios.length > 0);
  assert.deepEqual(studio.scenarios.map(scenario => scenario.caseName).sort(), [
    'channel-review-after-delegation-tool-miss', 'channel-review-user-names-delegation-tool',
  ]);
  assert.ok(pet.scenarios.every(scenario => scenario.track === 'pet-agent'));
  assert.throws(() => selectPromptEvalScenarios({ ...env, PROMPT_EVAL_TRACK: 'unknown' }), /Invalid PROMPT_EVAL_TRACK/);
});
