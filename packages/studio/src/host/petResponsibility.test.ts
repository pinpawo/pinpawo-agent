import assert from 'node:assert/strict';
import { test } from 'node:test';
import { definePetDocument } from '@pinpawo/pet-agent';
import { resolvePetResponsibility, supportsResponsibilityOverride } from './petResponsibility';

const template = definePetDocument({ content: [
  '# Executor',
  '',
  '<!-- studio:responsibility -->',
  'Maintain existing code.',
  '<!-- /studio:responsibility -->',
  '',
  'Use an isolated worktree.',
].join('\n') });

test('one definition gives each instance its own effective responsibility without replacing constraints', () => {
  assert.equal(supportsResponsibilityOverride(template), true);
  assert.equal(resolvePetResponsibility(template, undefined), template);
  const first = resolvePetResponsibility(template, 'Only execute TS migrations.');
  const second = resolvePetResponsibility(template, 'Implement the new feature.');
  assert.deepEqual(first, definePetDocument({ content: '# Executor\n\nOnly execute TS migrations.\n\nUse an isolated worktree.' }));
  assert.deepEqual(second, definePetDocument({ content: '# Executor\n\nImplement the new feature.\n\nUse an isolated worktree.' }));
  assert.notEqual(first?.digest, second?.digest);
  assert.ok(template.content.includes('Maintain existing code.'));
});

test('untagged and malformed documents cannot accidentally replace their constraints', () => {
  for (const content of [
    'Maintain existing code. Use an isolated worktree.',
    template.content + '\n<!-- /studio:responsibility -->',
    '<!-- /studio:responsibility -->\nA\n<!-- studio:responsibility -->',
  ]) {
    const document = definePetDocument({ content });
    assert.equal(supportsResponsibilityOverride(document), false);
    assert.equal(resolvePetResponsibility(document, undefined), document);
    let skipped = 0;
    assert.equal(resolvePetResponsibility(document, 'Not accepted', () => { skipped++; }), document);
    assert.equal(skipped, 1);
  }
  assert.equal(supportsResponsibilityOverride(undefined), true);
  assert.deepEqual(resolvePetResponsibility(undefined, 'Only migrate.'), definePetDocument({ content: 'Only migrate.' }));
  assert.equal(resolvePetResponsibility(undefined, undefined), undefined);
});

test('each shipped template has one replaceable focus and retains its fixed instructions', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const role of ['executor', 'issuer', 'reviewer', 'tester', 'wiki']) {
    const url = new URL(`../../templates/default/pets/${role}/PET.md`, import.meta.url);
    const source = definePetDocument({ content: await readFile(url, 'utf8') });
    assert.equal(supportsResponsibilityOverride(source), true, role);
    const [prefix, block] = source.content.split('<!-- studio:responsibility -->');
    const [focus, suffix] = block!.split('<!-- /studio:responsibility -->');
    assert.ok(focus!.trim() && suffix!.trim());
    assert.deepEqual(resolvePetResponsibility(source, 'Custom focus'),
      definePetDocument({ content: prefix + 'Custom focus' + suffix }));
    assert.equal(resolvePetResponsibility(source, undefined), source);
  }
});
