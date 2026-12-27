import {
  AuthorizationPolicies,
  defineToolkit,
  ReviewPolicies,
  type AgentToolkit,
} from '@pinpawo/pet-agent';
import {
  executionScopedDefinitions,
  pickDefinitions,
  shellAvailability,
  shellRequirement,
  type ShellToolkitDependencies,
} from '../toolDefinitions';
import { createProcessTools, processOperationMetadata } from './processTools';
import {
  createInspectShellTool,
  createRunShellTool,
  createStartProcessTool,
  getCurrentTimeTool,
  normalizeShellAuthorizationInput,
  shellOperationMetadata,
} from './shellTools';

export const SHELL_TOOLKIT_NAME = 'shell';

const shellToolkitInstructions = [
  '专用工具能完成时直接使用，不用命令替代。当前时间用 get_current_time。短只读检查用 inspect_shell，搜索用 rg，查询 JSON 用 jq，不为这类查询运行临时脚本。',
  '安装依赖、完整构建、长测试和持续任务用 start_process。按 processId 用 wait_process 跟进，list_processes 找回，terminate_process 停止，不重复启动。其余必要的短命令用 run_shell。只运行非交互命令。',
  '检查命令形式不受支持时，优先改成支持的查询。确无合适工具且仍在授权范围内时才走命令审核。需要审批时等待决定，遵循拒绝反馈，不换工具绕过。',
  '查看 GitHub PR、issue、检查或运行日志时，用 inspect_shell 运行 gh。审查 PR 用 gh pr view 和 gh pr diff，不用网页或 http_fetch。概览不含评论正文，按需用 --comments，量大时用 gh api 分页或 --jq 选字段。直接运行 gh 时给齐非交互参数，禁用 --web，长正文用 --body-file，合并时显式指定策略。',
  '丢弃改动、删除、强推、合并、发布、修改权限或密钥等高风险动作须在任务范围内，先确认对象和影响，遵守审批。超时不会回滚，先核对终止状态和已产生的影响，结果未知时不重启。',
];

export function createShellToolDefinitions({ shell }: ShellToolkitDependencies) {
  const inspectShell = createInspectShellTool(shell);
  const definitions = executionScopedDefinitions(
    [inspectShell, getCurrentTimeTool, createRunShellTool(shell), createStartProcessTool(shell), ...createProcessTools(shell)],
    { ...shellOperationMetadata, ...processOperationMetadata },
    {
      run_shell: ReviewPolicies.required({
        authorization: AuthorizationPolicies.exact({
          // Timeout does not change the command/cwd authorization scope.
          reuseAutoReview: true,
          subject: ({ input }) => normalizeShellAuthorizationInput(input),
        }),
      }),
      start_process: ReviewPolicies.required({
        authorization: AuthorizationPolicies.exact({
          reuseAutoReview: true,
          subject: ({ input }) => normalizeShellAuthorizationInput(input),
        }),
      }),
      // The process tools carry no review policy on purpose. They only address
      // processes an approved start_process already started in this same Agent
      // session, so waiting on one, listing them, or stopping one grants no
      // authority the command did not already have — the same reasoning that
      // leaves browser_close unreviewed.
    },
  );
  return { tools: definitions, inspection: pickDefinitions(definitions, [inspectShell, getCurrentTimeTool]) };
}

/** Commands and managed processes through ShellRS. */
export function createShellToolkit(deps: ShellToolkitDependencies): AgentToolkit {
  return defineToolkit({
    name: SHELL_TOOLKIT_NAME,
    description: '执行 shell 命令与托管长任务：免审批的检查命令、需审批的 run_shell / start_process、进程管理和当前时间。',
    tools: createShellToolDefinitions(deps).tools,
    instructions: shellToolkitInstructions.join('\n'),
    requires: shellRequirement,
    availability: shellAvailability(deps.shell),
  });
}
