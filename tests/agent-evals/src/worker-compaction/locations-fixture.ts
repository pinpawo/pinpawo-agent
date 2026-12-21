import { createHash } from 'node:crypto';
import { tool, type StructuredTool } from '@langchain/core/tools';
import { z } from 'zod';

export type Version = 'stable' | 'shift' | 'replace';
export type Target = { label: string; value: string; start: number; end: number };
export type Read = { version: Version; tool: string; path: string; lines: number[] };

const routes = (first: number, count: number) => Array.from({ length: count }, (_, i) =>
  `export const dock${first + i} = 'R${first + i}-${'ABCDE'[i % 5]}';`);

// Stable and shifted snapshots use identical implementations. In the replacement
// snapshot the old locations still contain valid TS with the previous values.
export function source(seed: string, version: Version) {
  const hash = createHash('sha256').update(seed).digest();
  const lines = routes(1000, 1680);
  const targets: Target[] = [];
  const code = (offset: number) => 'ZN-' + hash.toString('hex', offset, offset + 3).toUpperCase();
  const put = (start: number, label: string, value: string) => {
    lines.splice(start - 1, 3, `export function ${label}() {`, `  return '${value}';`, '}');
  };
  const firstShift = 50 + hash[2] % 51;
  const nextShift = 45 + hash[3] % 51;
  if (version === 'shift') {
    lines.splice(70, 0, ...routes(3000, firstShift));
    lines.splice(850, 0, ...routes(4000, nextShift));
  }
  for (const [i, label] of ['pickupZone', 'returnsZone'].entries()) {
    let start = (i === 0 ? 260 : 1130) + hash[i];
    let value = code(6 + i * 3);
    if (version === 'shift') start += firstShift + i * nextShift;
    if (version === 'replace') {
      put(start, i === 0 ? 'legacyPickupZone' : 'legacyReturnsZone', value);
      start += 120 + hash[4 + i] % 45;
      value = code(12 + i * 3);
    }
    put(start, label, value);
    targets.push({ label, value, start, end: start + 2 });
  }
  return { path: 'src/routing.ts', lines, targets };
}

// Only the in-memory file is accessible. Both tools account for the actual
// numbered lines returned, including overlaps and short reads at EOF.
export function workspace(seed: string) {
  let version: Version = 'stable';
  let file = source(seed, version);
  const reads: Read[] = [];
  function read(name: string, path: string, render: (lines: number[]) => string) {
    const lines: number[] = [];
    reads.push({ version, tool: name, path, lines });
    return path.replace(/^\.\//, '') === file.path ? render(lines) : 'Error: file not found';
  }
  const numbered = (n: number) => `${n}: ${file.lines[n - 1]}`;
  const chunk = tool(({ path, startLine = 1, endLine }) => read('view_file_chunk', path, lines => {
    const total = file.lines.length;
    const end = Math.min(endLine ?? startLine + 199, total);
    if (startLine > end) return `Error: invalid line range, totalLines=${total}`;
    // Host reserves 1000 bytes of its 50,000 byte response for the footer.
    // Every generated line is short and ASCII.
    let bytes = 0;
    for (let n = startLine; n <= end; n++) {
      bytes += numbered(n).length + (lines.length ? 1 : 0);
      if (bytes > 49_000) break;
      lines.push(n);
    }
    const last = lines.at(-1)!;
    const next = last < total ? `nextStartLine=${last + 1}` : 'complete';
    const limit = last < end ? '; stopped at 50000-byte limit' : '';
    return lines.map(numbered).join('\n') + `\n\n[lines ${startLine}-${last} of ${total}; ${next}${limit}]`;
  }), {
    name: 'view_file_chunk',
    description: '按行读取文件片段，返回带行号正文和实际范围。默认从第 1 行开始，默认最多 200 行，单次最多 50000 字节。',
    schema: z.object({ path: z.string(), startLine: z.number().int().positive().optional(),
      endLine: z.number().int().positive().optional() }),
  });
  const search = tool(({ path, query }) => read('search_file', path, lines => {
    for (const [i, line] of file.lines.entries()) {
      if (line.includes(query)) lines.push(i + 1);
      if (lines.length === 50) break;
    }
    return lines.map(numbered).join('\n') || '没有匹配行。';
  }), {
    name: 'search_file',
    description: '按区分大小写的普通子串搜索文件，返回前 50 个匹配行及其行号。',
    schema: z.object({ path: z.string(), query: z.string().min(1) }),
  });
  const tools: StructuredTool[] = [chunk, search];
  return { tools, reads, setVersion(next: Version) {
    version = next;
    file = source(seed, version);
  } };
}
