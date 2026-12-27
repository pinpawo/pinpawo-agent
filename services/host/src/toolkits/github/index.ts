import { defineToolkit, type AgentToolkit } from '@pinpawo/pet-agent';
import {
  executionScopedDefinitions,
  shellAvailability,
  shellRequirement,
  type ShellToolkitDependencies,
} from '../toolDefinitions';
import { createGithubTools, githubOperationMetadata } from './githubTools';

export const GITHUB_TOOLKIT_NAME = 'github';

const githubToolkitInstructions = [
  '创建 PR 或 issue 用 gh_pr_create 或 gh_issue_create，标题和正文作为参数传入。两者直接执行，先核对目标和内容。其他写操作仅在授权范围内走受审命令。',
];

/** GitHub PR and issue creation through the gh CLI on ShellRS. */
export function createGithubToolkit(deps: ShellToolkitDependencies): AgentToolkit {
  return defineToolkit({
    name: GITHUB_TOOLKIT_NAME,
    description: '创建 GitHub PR 和 issue，不需要审批。',
    tools: executionScopedDefinitions(createGithubTools(deps.shell).githubTools, githubOperationMetadata, {}),
    instructions: githubToolkitInstructions.join('\n'),
    requires: shellRequirement,
    availability: shellAvailability(deps.shell),
  });
}
