import { spawnSync } from 'node:child_process';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { executionRecords } from './proof-evidence';

type Sample = Parameters<typeof executionRecords>[0];
const fields = {
  pattern: z.string().optional().describe('ripgrep regex over tool names, arguments and result lines. Omit for a preview of each call.'),
  literal: z.boolean().optional().describe('Match the pattern as plain text.'),
  tool: z.string().optional().describe('Exact tool name, if known.'),
  delegation_id: z.string().optional().describe('Limit to one delivery.scope.delegationId.'),
  context: z.number().int().nonnegative().optional().describe('Extra result lines around each hit. Default 0.'),
  limit: z.number().int().positive().optional().describe('Maximum matching calls to return. Default 20.'),
};
const schema = z.object(fields).strict();
const combined = schema.extend({
  detail: z.enum(['compact', 'full']).optional().describe('Matching lines by default. Full returns the complete matching calls and results.'),
});

function records(sample: Sample, delegationId?: string) {
  return executionRecords(sample, delegationId).flatMap(({ period, pairs }) =>
    pairs.map(({ call, result }) => ({ period, call, result })));
}

// Feed only the already scoped text on stdin. No shell, paths, user flags or
// per-case patterns. Preserve line offsets so a match cannot cross calls.
function grep(input: string[], pattern: string, literal: boolean) {
  if (pattern.includes('\0')) return null;
  const args = ['--no-config', '--color=never', '--no-heading', '-n', ...(literal ? ['-F'] : []), '-e', pattern, '-'];
  const run = spawnSync('rg', args, { input: input.join('\n') + '\n', encoding: 'utf8',
    timeout: 5000, maxBuffer: 8 * 1024 * 1024, env: { PATH: process.env.PATH } });
  if (run.error) throw run.error;
  if (run.status === 2) return null;
  if (run.status !== 0 && run.status !== 1) throw new Error('Unexpected ripgrep exit');
  return new Set(Array.from(run.stdout.matchAll(/^(\d+):/gm), m => Number(m[1]) - 1));
}

export function searchRecords(sample: Sample, options: z.infer<typeof combined>) {
  const { pattern, literal = false, context = 0, limit = 20 } = options;
  const input: string[] = [];
  const rows = records(sample, options.delegation_id).filter(({ call }) =>
    options.tool === undefined || call.name === options.tool).map(row => {
    const start = input.length;
    const lines = row.result.content.split('\n');
    input.push(row.call.name, JSON.stringify(row.call.args), ...lines);
    return { ...row, start, lines };
  });
  const hits = pattern ? grep(input, pattern, literal) : undefined;
  if (hits === null) return { error: 'Invalid ripgrep pattern.' };
  const matches = rows.flatMap(({ period, call, result, start, lines }) => {
    const inCall = !hits || hits.has(start) || hits.has(start + 1);
    const indices = lines.flatMap((_, i) => hits?.has(start + 2 + i) ? [i] : []);
    if (!inCall && !indices.length) return [];
    // For a name/argument hit with no matching result, show the first line.
    if (!indices.length) indices.push(0);
    const snippet = lines.flatMap((text, i) => indices.some(n => Math.abs(n - i) <= context)
      ? [{ line: i + 1, text }] : []);
    return [{ period, call_id: call.id, tool: call.name, ...(options.detail === 'full'
      ? { call, result } : { args: call.args, status: result.status, lines: snippet, result_lines: lines.length }) }];
  });
  return { total: matches.length, matches: matches.slice(0, limit) };
}

const description = 'After delegate_capability returns, search retained tool calls and results from the last delegation and earlier work by the same Capability. Returns matching calls with IDs and numbered snippets. Cannot rerun work or check live state.';

export function searchTools(sample: Sample, arm: 'B' | 'C' | 'D') {
  if (arm === 'B') return { queryAgentMessages: tool(options => JSON.stringify(searchRecords(sample, options)),
    { name: 'query_agent_messages', description, schema: combined }) };
  const searchExecution = tool(options => JSON.stringify(searchRecords(sample, options)),
    { name: 'search_execution', description, schema });
  if (arm === 'D') return { searchExecution };
  const readExecution = tool(({ call_id }) => JSON.stringify({
    record: records(sample).find(({ call }) => call.id === call_id) ?? null,
  }), {
    name: 'read_execution',
    description: 'Read the original tool call and complete result by call ID from the same retained history as search_execution.',
    schema: z.object({ call_id: z.string().min(1) }).strict(),
  });
  return { searchExecution, readExecution };
}
