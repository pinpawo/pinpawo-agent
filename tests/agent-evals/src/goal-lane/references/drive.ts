import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { manuscriptRegistry } from '../writing/trial';

export function referenceDrive(resources: readonly { ref: string; title: string; body: string }[]) {
  const files = new Map<string, string>();
  const reads: string[] = [];
  const lists: string[] = [];
  const events: { read?: string; list?: string }[] = [];
  const read = tool(({ ref }) => {
    reads.push(ref);
    events.push({ read: ref });
    const resource = resources.find(r => r.ref === ref);
    return JSON.stringify(resource
      ? { ref, title: resource.title, body: resource.body }
      : { error: '未找到该资料' });
  }, {
    name: 'read_resource', description: '按完整引用读取资料正文。引用可以是文件路径、工具返回的键或 artifact:// URI。',
    schema: z.object({ ref: z.string().min(1) }).strict(),
  });
  const list = tool(({ keyword = '' }) => {
    lists.push(keyword);
    events.push({ list: keyword });
    const query = keyword.trim().toLowerCase();
    return JSON.stringify(resources
      .filter(({ ref, title }) => ref.toLowerCase().includes(query) || title.toLowerCase().includes(query))
      .map(({ ref, title }) => ({ ref, title })));
  }, {
    name: 'list_resources', description: '列出已有资料的引用和标题，可按引用或标题中的关键词查找。',
    schema: z.object({ keyword: z.string().optional() }).strict(),
  });
  const registry = manuscriptRegistry(files, [{ tool: read }, { tool: list }]);
  return { files, registry, reads, lists, events };
}
