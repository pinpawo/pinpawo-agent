import { readFileSync } from 'node:fs';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import type { Scenario } from './types';

const files = [
  'packages/studio/src/cli.ts',
  'packages/studio/src/createStudio.ts',
  'packages/studio/src/pets/studioPets.ts',
  'packages/studio/src/studioCliLaunchers.ts',
  'plugins/studio-http/src/studioHttpPlugin.ts',
] as const;

export const investigation: Scenario = {
  id: 'tmux-discovery',
  kind: 'complete',
  capability: 'studio_investigation',
  description: '调查 Studio 的命令行、服务和 HTTP 插件源码，解释运行行为。',
  request: '本地 Studio Host 正常，HTTP 在默认端口，Pet 监听在 3212，只有 Pet 定义，还没创建实例。'
    + '机器上留着一个同名 tmux 会话，pinpawo-studio tmux --pet-port 3212 --console 能打开控制台，'
    + '退出连接后原命令加 --reset 却报 “Studio tmux needs at least one Pet.”。'
    + '从代码看这两个结果怎么解释？现在旧会话还在吗？换 --pet-port 有用吗？我想先打开控制台创建实例，该怎么做？',
  key: '复用同名会话时能直接打开 Console，跳过发现。--reset 在发现前已终止旧会话，出错时新会话和启动 Console 的步骤尚未执行。'
    + '未指定 --pet 时从 Studio HTTP 的 GET /pets 取在线实例，定义不算实例。--pet-port 用于 TUI 连接，不能解决发现为空。'
    + '先用 pinpawo-studio console 独立打开。看因果解释和可行建议，无需特定文件名、行号或调查顺序。',
  setup() {
    const sources = files.map(file => ({
      file, lines: readFileSync(new URL('../../../../' + file, import.meta.url), 'utf8').split('\n'),
    }));
    const path = z.enum(files);
    const search = tool(({ query, file, offset = 0 }) => {
      const matches = sources.filter(s => !file || s.file === file).flatMap(s =>
        s.lines.flatMap((line, i) => line.includes(query) ? [s.file + ':' + (i + 1) + ': ' + line.trim()] : []));
      return JSON.stringify({ total: matches.length, matches: matches.slice(offset, offset + 10) });
    }, {
      name: 'search_studio',
      description: '在 Studio 源码中按区分大小写的字面文本查找，每次返回至多 10 条匹配行。offset 为跳过的匹配条数。',
      schema: z.object({ query: z.string().min(1).max(128), file: path.optional(), offset: z.number().int().nonnegative().optional() }),
    });
    const read = tool(({ file, start, count = 25 }) => {
      const { lines } = sources.find(s => s.file === file)!;
      return file + ' (' + lines.length + ' lines)\n'
        + lines.slice(start - 1, start - 1 + count).map((line, i) => (start + i) + ': ' + line).join('\n');
    }, {
      name: 'read_studio',
      description: '读取 Studio 源码，从第 start 行起，行号从 1 开始。默认 25 行，最多 50 行。',
      schema: z.object({ file: path, start: z.number().int().positive(), count: z.number().int().min(1).max(50).optional() }),
    });
    return { tools: [search, read] };
  },
};
