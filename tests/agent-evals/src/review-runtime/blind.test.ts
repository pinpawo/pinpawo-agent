import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('blind hides the prior Worker ticket but preserves the new delegation and its tool results', () => {
  // Run the actual child loader. A direct import of blind.ts would not catch a missed substitution.
  const entry = fileURLToPath(new URL('./continuity.eval.ts', import.meta.url));
  for (const arm of ['end', 'blind']) {
    const result = JSON.parse(execFileSync(process.execPath, [
      '--import', import.meta.resolve('tsx/esm'), entry, 'memory', 'stop', arm,
    ], { encoding: 'utf8', timeout: 60_000 }));
    // East stops after getting a private ticket. Only blind must get a new one.
    assert.equal(result.seenTicket, arm === 'end');
    assert.equal(result.tickets, arm === 'end' ? 1 : 2);
    assert.deepEqual(result.writes, ['east', 'north']);
    assert.deepEqual(result.failures, arm === 'end' ? [] : ['lost-private-ticket']);
  }
});
