import assert from 'node:assert/strict';
import test from 'node:test';
import { launchStudioTmux, type StudioTmuxLauncherDependencies } from '../../../../packages/studio/src/studioCliLaunchers';
import { investigation } from './investigation';

test('Studio source search and line reads agree and are bounded', async () => {
  const [search, read] = investigation.setup().tools;
  const { total, matches } = JSON.parse(await search.invoke({ query: 'const' }));
  assert.ok(total > 10);
  assert.equal(matches.length, 10);
  const [file, line, ...text] = matches[0].split(':');
  const snippet = await read.invoke({ file, start: Number(line), count: 1 });
  assert.equal(snippet.split('\n').length, 2);
  assert.ok(snippet.endsWith(text.join(':').trim()));
  await assert.rejects(read.invoke({ file, start: 1, count: 51 }));
  await assert.rejects(read.invoke({ file: '../other.ts', start: 1 }));
});

test('Studio reuses an existing session but reset removes it before empty discovery fails', async () => {
  const calls: string[] = [];
  const launcher: StudioTmuxLauncherDependencies = {
    runTmux: async ([command]) => { calls.push(command); return { stdout: '', stderr: '' }; },
    discoverPetIds: async url => { calls.push(url); return []; },
    openConsole: () => { calls.push('open'); },
    interactive: false, petCliPath: '/unused', writeOutput: () => {},
  };
  const options = { agentSessionPort: 3212, openConsole: true };
  await launchStudioTmux(options, launcher);
  assert.deepEqual(calls, ['has-session', 'open']);
  calls.length = 0;
  await assert.rejects(launchStudioTmux({ ...options, reset: true }, launcher), /needs at least one Pet/);
  assert.deepEqual(calls, ['has-session', 'kill-session', 'http://127.0.0.1:3211']);
});
