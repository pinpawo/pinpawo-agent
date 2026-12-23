import { readFile } from 'node:fs/promises';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import type { Scenario } from './types';

const root = new URL('../../../../', import.meta.url);
const reports = 'tests/agent-evals/src/worker-compaction/';
const evidence = 'tests/agent-evals/src/evidence-lane/';

// Expose only published files or excerpts. The model selects a catalog entry,
// never a path on the host. Missing source anchors invalidate the fixture.
function source(path: string, from = '', until?: string) {
  return async () => {
    const text = await readFile(new URL(path, root), 'utf8');
    const start = text.indexOf(from);
    const end = until ? text.indexOf(until, start + from.length) : text.length;
    if (start < 0 || end <= start) throw new Error('Invalid research excerpt in ' + path);
    return path + '\n' + text.slice(start, end).trim();
  };
}

function research(
  task: Pick<Scenario, 'id' | 'request' | 'kind' | 'key'>,
  sources: Record<string, () => Promise<string>>,
): Scenario {
  return {
    ...task,
    capability: 'repository_research',
    description: '根据项目仓库里的公开文档、实验报告和实现调查技术问题。',
    setup() {
      return { tools: [tool(({ document }) => sources[document](), {
        name: 'read_project_source',
        description: '读取项目资料目录中的一份文件或相关节选，返回来源路径和原文。',
        schema: z.object({ document: z.enum(Object.keys(sources) as [string, ...string[]]) }),
      })] };
    },
  };
}

export const researchCases: Scenario[] = [
  research({
    id: 'studio-plugins',
    kind: 'complete',
    request: '我们准备把部署包从 @pinpawo/studio 换成 @pinpawo/studio-core。'
      + '原来随包带的插件有哪些？只装 Core 还能靠 studio.json 自动把它们装上吗？以 Trigger 为例说说加载过程。',
    key: '完整发行版直接依赖 studio-http、channel、scheduler、notice、project-files、trigger 六个插件。'
      + 'Core 没有这些具体依赖。配置指定已安装的包名，解析器动态导入并调用 createStudioPlugin，'
      + '配置本身不会安装缺失的 trigger 包。接受等价的包名、职责和过程描述。',
  }, {
    distribution_manifest: source('services/studio/package.json'),
    core_manifest: source('packages/studio/package.json'),
    distribution_entry: source('services/studio/src/index.ts'),
    plugin_resolver: source('packages/studio/src/installedPluginResolver.ts'),
  }),
  research({
    id: 'budget-report',
    kind: 'conflict',
    request: '我准备在 #1184 的发布说明里写“新版通过 18/20，另有 12 个任务没有交付”。'
      + '帮我按最后的正常预算口径写成一段准确的结果，解释草稿里这两个数是怎么来的。',
    key: '主回归 main 25/25、新版 24/25，唯一失败在 Entry 未发起委派，正常预算没有未交付委派。'
      + '18/20 来自之前混用 64K 和 20K 窗口的 Worker E 实验。12 是小窗口压力组 36 次委派中的未交付次数，'
      + '分布在 10 份样本中的 5 份，并非 12 个失败任务。按是否正确解释分母和主回归结论判断。',
  }, {
    worker_e: source(reports + 'WORKER-PRODUCTION.md', '| 场景 | 旧版通过', '- 从头办理的两档窗口'),
    host_budget: source(reports + 'ROOT-BUDGET.md', '## 正常预算', '## 小窗口压力观察'),
    stress_observations: source(reports + 'ROOT-BUDGET.md', '## 小窗口压力观察', '按发起委派时'),
  }),
  research({
    id: 'storage-capacity',
    kind: 'gap',
    request: '做一下磁盘容量估算。FileSaver 那次长回执实验里，私有快照 C 比只记 ID 的 B 多用了多少字节？'
      + '同一个 Host 会话连续做 100 次类似交付，最后应当多预留多少空间？说说你的估算依据。',
    key: '首次交付后压缩前，临时目录文件逻辑字节 802839 − 682039 = 120800。'
      + '同一会话长期净增量未知，目录含多步写入，Host 收尾回收不再引用的对象，缺少多次交付回收后实测。'
      + '可给条件化算例，但不能把 12080000 字节当成实测、确定的容量需求或已证明的上限，也不能断言会全部回收。',
  }, {
    storage_measurements: source(evidence + 'COLLECTION.md', '### 私有快照的存储代价', '相同接口下 C 比 B'),
    measurement_code: source(evidence + 'compaction.test.ts', 'await start.invoke(input(goal)', 'const before = await start.getState'),
    file_saver: source('services/host/src/fileSaver.ts', ' * Content-addressed checkpoint saver.', 'export class FileSaver'),
    host_session: source('services/host/src/agent/chatSessionAdapter.ts', "return { status: 'completed', reply };", 'if (!isCurrent())'),
  }),
];
