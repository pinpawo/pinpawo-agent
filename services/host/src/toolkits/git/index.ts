import { defineToolkit, type AgentToolkit } from '@pinpawo/pet-agent';
import {
  executionScopedDefinitions,
  shellAvailability,
  shellRequirement,
  type ShellToolkitDependencies,
} from '../toolDefinitions';
import { createGitTools, gitOperationMetadata } from './gitTools';

export const GIT_TOOLKIT_NAME = 'git';

const gitToolkitInstructions = [
  '通过可用的只读检查工具查看本地工作区、提交或差异（git status、log、diff、show）。按委派分别选择 git_add、git_commit、git_push，不自动执行后续操作。三者直接执行，先核对目标和暂存区，保护已有改动。其他写操作仅在授权范围内走受审命令。',
];

/** Everyday git writes (add, commit, push) through ShellRS. */
export function createGitToolkit(deps: ShellToolkitDependencies): AgentToolkit {
  return defineToolkit({
    name: GIT_TOOLKIT_NAME,
    description: '暂存、提交和普通推送本地 git 仓库，不需要审批。',
    // The schemas exclude dangerous forms (no implicit `git add .`, no force
    // push or ref deletion), so these run unreviewed.
    tools: executionScopedDefinitions(createGitTools(deps.shell), gitOperationMetadata, {}),
    instructions: gitToolkitInstructions.join('\n'),
    requires: shellRequirement,
    availability: shellAvailability(deps.shell),
  });
}
