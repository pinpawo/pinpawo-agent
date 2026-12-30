import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Command } from 'commander';
import { assertChatCapabilityInstallable, registerCapabilityCommand } from './capability';

test('Chat Capability installation rejects every Host-owned name', () => {
  for (const name of ['general', 'explore', 'capability_creator', 'browser']) {
    assert.throws(
      () => assertChatCapabilityInstallable(name),
      new RegExp(`Capability "${name}" conflicts with a Chat Host Capability`),
    );
  }
});

test('Chat Capability installation accepts an external Capability name', () => {
  assert.doesNotThrow(() => assertChatCapabilityInstallable('document_writer'));
});

test('capability install rejects a directory with an entry declaration before copying', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'capability-install-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'CAPABILITY.md'), [
    '---', 'name: entry_example', 'description: Example', 'version: 1', 'uses: []',
    'entry: ./index.js', '---', 'Read the input.',
  ].join('\n'));
  const program = new Command();
  registerCapabilityCommand(program);
  await assert.rejects(
    program.parseAsync(['capability', 'install', dir], { from: 'user' }),
    /unsupported frontmatter field\(s\): entry/,
  );
});
