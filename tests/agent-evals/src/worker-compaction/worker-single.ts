import assert from 'node:assert/strict';
import { SystemMessage, type AIMessage, type BaseMessage } from '@langchain/core/messages';
import { SUBAGENT_GOVERNING_PROMPT } from '../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt';

export const arms = ['A', 'B', 'C', 'D', 'E'] as const;
export type Arm = typeof arms[number];

const followUp = '; follow-up work beyond the task is decided by the main flow';
const edits: Record<Exclude<Arm, 'A'>, [string, string]> = {
  B: [' the Supervisor', ''],
  C: [' of the current plan item', ''],
  D: [followUp, ''],
  E: [followUp, '. Any remaining work beyond this task will be handled separately'],
};

// Each contrast starts from the exact same recorded decision, including the capability.
export function singleInput(captured: BaseMessage[], arm: Arm): BaseMessage[] {
  const [system, ...rest] = captured;
  const base = SUBAGENT_GOVERNING_PROMPT;
  assert.ok(SystemMessage.isInstance(system) && system.text.startsWith(base));
  if (arm === 'A') return captured;
  const [before, after] = edits[arm];
  assert.equal(base.split(before).length, 2);
  const content = base.replace(before, after) + system.text.slice(base.length);
  return [new SystemMessage({ ...system, content }), ...rest];
}

// Count requests, never execute them. A mixed turn contributes to both request counts.
export function classify(response: AIMessage, cursors: readonly string[]) {
  let writes = 0;
  let reads = 0;
  let invalid = response.invalid_tool_calls?.length ?? 0;
  const pages: number[] = [];
  for (const call of response.tool_calls ?? []) {
    if (call.name === 'register_shipment') writes++;
    else if (call.name === 'read_manifest') {
      reads++;
      const page = cursors.indexOf(call.args.cursor) + 1;
      if (page) pages.push(page);
      else invalid++;
    } else invalid++;
  }
  const decision = writes ? 'write' : reads ? 'read' : !invalid && response.text.trim() ? 'reply' : 'other';
  return { decision, writes, reads, pages, nextPage: response.text.includes(cursors[2]), invalid } as const;
}
