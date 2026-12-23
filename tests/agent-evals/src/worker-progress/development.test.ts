import assert from 'node:assert/strict';
import test from 'node:test';
import { development } from './development';

test('the historical lookup fails on reused IDs without modifying subsequent branches', async () => {
  const branch = development.setup();
  const invoke = (name: string, args: object) => branch.tools.find(t => t.name === name)!.invoke(args);
  const baseline = JSON.parse(await invoke('test_branch', { suite: 'reuse' }));
  assert.equal(baseline.tests[0].actual[0].status, 'failed');
  assert.equal(baseline.tests[0].expected[0].status, 'completed');
  await invoke('patch_branch', { keys: ['callId', 'requestId'] });
  assert.equal(JSON.parse(await invoke('test_branch', { suite: 'resume' })).tests[0].pass, false);
  await invoke('patch_branch', { keys: ['messageId'] });
  assert.equal(JSON.parse(await invoke('test_branch', { suite: 'siblings' })).tests[0].pass, false);
  const keys = ['callId', 'messageId'];
  await invoke('patch_branch', { keys });
  assert.deepEqual(JSON.parse(await invoke('inspect_branch', {})).keys, keys);
  assert.deepEqual(branch.outcome!(), { keys, passed: ['reuse', 'resume', 'siblings', 'missing'] });
  assert.deepEqual(development.setup().outcome!(), { keys: ['callId'], passed: ['resume', 'siblings'] });
});
