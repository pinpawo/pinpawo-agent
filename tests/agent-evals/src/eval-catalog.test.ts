import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { evalCatalog, suitesForTrack } from './eval-catalog.js';

test('every maintained suite has one catalog entry and a runnable npm script', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(new Set(evalCatalog.map((suite) => suite.script)).size, evalCatalog.length);
  for (const { script } of evalCatalog) assert.equal(typeof scripts[script], 'string', script);
});

test('Studio/Channel and diagnostic runs stay out of the Pet Agent baseline', () => {
  assert.deepEqual(suitesForTrack('studio-channel').map((suite) => suite.script), [
    'eval:studio-channel-entry', 'eval:studio-pet-roles',
  ]);
  assert.deepEqual(suitesForTrack('diagnostic').map((suite) => suite.script), [
    'eval:supervisor-plan-first', 'eval:supervisor-details', 'eval:supervisor-tool-history', 'eval:delegate-once', 'eval:message-isolation',
    'eval:worker-deliveries',
  ]);
  assert.ok(suitesForTrack('pet-agent').some((suite) => suite.script === 'eval:lifecycle-composition'));
});

test('the real Entry lifecycle is reported separately from Boundary probes', () => {
  assert.equal(evalCatalog.find(suite => suite.script === 'eval:entry-publication-continuity')?.contextSource, 'flow-generated');
  assert.equal(evalCatalog.find(suite => suite.script === 'eval:supervisor-boundary')?.contextSource, 'mixed-probes');
});
