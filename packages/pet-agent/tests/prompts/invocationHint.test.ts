import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { buildInvocationHintContext } from '../../src/prompts/invocationHint';
import { escapeXmlAttribute, xmlTextBlock } from '../../src/prompts/xml';

test('external instruction and model focus retain separate provenance and escaped data boundaries', () => {
  const hint = { source: `${randomUUID()}"<>&`, instruction: `${randomUUID()}]]>`, focus: randomUUID() };
  const rendered = buildInvocationHintContext(hint, 'supervisor');
  assert.ok(rendered.includes(`source="${escapeXmlAttribute(hint.source)}"`));
  const unindented = rendered.replace(/^  /gm, '');
  assert.ok(unindented.includes(xmlTextBlock('instruction', hint.instruction, ' origin="external_provider"')));
  assert.ok(unindented.includes(xmlTextBlock('focus', hint.focus, ' origin="routing_model" role="suggestion"')));
  assert.equal(rendered.split(hint.focus).length - 1, 1);
  const withoutFocus = buildInvocationHintContext({ source: hint.source, instruction: hint.instruction }, 'supervisor');
  assert.equal(withoutFocus.includes('<focus'), false);

  const entry = buildInvocationHintContext(hint, 'entry');
  for (const value of Object.values(hint)) assert.equal(entry.includes(value), false);
});
