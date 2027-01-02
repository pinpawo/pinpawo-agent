import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('a fresh delegation cannot inherit unpublished tool output after stop; approval resumes the original one', () => {
  const entry = fileURLToPath(new URL('./continuity.eval.ts', import.meta.url));
  for (const scenario of ['stop', 'review-approve']) {
    const result = JSON.parse(execFileSync(process.execPath, [
      '--import', import.meta.resolve('tsx/esm'), entry, 'memory', scenario, 'production',
    ], { encoding: 'utf8', timeout: 60_000 }));
    assert.deepEqual(result.writes, ['east', 'north']);
    assert.equal(result.tickets, scenario === 'stop' ? 2 : 1);
    if (scenario === 'stop') assert.equal(result.seenTicket, false);
    // Preserve the old continuity score, including its stricter private-ticket requirement.
    assert.deepEqual(result.failures, scenario === 'stop' ? ['lost-private-ticket'] : []);
  }
});
