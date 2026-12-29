import assert from 'node:assert/strict';
import { xmlTextBlock } from '../../../packages/pet-agent/src/prompts/xml';

type Input = { type: string; id?: string; name?: string } & ({ text: string } | { content: string });

// Read the actual model input, including split CDATA sections in historical results.
const projection = /^<previous_execution( [^>]*)>\s*<!\[CDATA\[([\s\S]*)\]\]>\s*<\/previous_execution>$/;
export function projectedReceiptText(text: string) {
  return projection.exec(text)?.[2].replaceAll(']]]]><![CDATA[>', ']]>').trim();
}

export function modelReceipt(message: Input) {
  const text = 'text' in message ? message.text : message.content;
  const body = message.type === 'tool' && message.name === 'delegate_capability' ? text
    : message.type === 'ai' ? projectedReceiptText(text) : undefined;
  if (!body) return;
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    return; // A refusal before execution may be plain feedback.
  }
  if (!payload || !Object.hasOwn(payload, 'delivery')) return;
  assert.ok(message.id && payload.message_id === message.id, 'Mismatched delegation receipt');
  assert.ok(payload.delivery === null || !Object.hasOwn(payload.delivery, 'id'), 'Unexpected delivery.id');
  return payload;
}

// Independent runs have distinct IDs. Compare only after validating the original,
// leaving nested references, wrapper attributes and the raw trace untouched.
export function comparisonText(message: Input) {
  const text = 'text' in message ? message.text : message.content;
  const receipt = modelReceipt(message);
  if (!receipt) return text;
  const normalized = JSON.stringify({ ...receipt, message_id: '<receipt-id>' });
  return message.type === 'tool' ? normalized : xmlTextBlock('previous_execution', normalized, projection.exec(text)![1]);
}
