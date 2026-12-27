import {
  AuthorizationPolicies,
  defineToolkit,
  ReviewPolicies,
  type AgentToolkit,
} from '@pinpawo/pet-agent';
import { executionScopedDefinitions } from '../toolDefinitions';
import {
  downloadFileTool,
  httpFetchTool,
  networkOperationMetadata,
  normalizeHttpFetchAuthorizationInput,
} from './networkTools';

export const WEB_TOOLKIT_NAME = 'web';

const webToolkitInstructions = [
  '有专用查询方式时遵循对应 Toolkit 的说明。其余静态网页或 API 用 http_fetch。从 HTTP(S) 链接保存文件到本机用 download_file。需要登录态、页面交互或动态渲染而当前没有浏览器能力时，说明缺口并交回 Supervisor。',
];

/** HTTP access. Runs in the Host process, so it needs no RS and is always available. */
export function createWebToolkit(): AgentToolkit {
  return defineToolkit({
    name: WEB_TOOLKIT_NAME,
    description: '通过 HTTP 获取网页、API 内容和下载文件。',
    tools: executionScopedDefinitions([httpFetchTool, downloadFileTool], networkOperationMetadata, {
      http_fetch: ReviewPolicies.required({
        authorization: AuthorizationPolicies.exact({
          // Same origin and method stay within the approved scope.
          reuseAutoReview: true,
          subject: ({ input }) => normalizeHttpFetchAuthorizationInput(input),
        }),
      }),
      download_file: ReviewPolicies.required({ authorization: 'exact' }),
    }),
    instructions: webToolkitInstructions.join('\n'),
  });
}
