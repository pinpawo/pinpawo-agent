import {
  defineCapability,
  defineInstructionDocument,
  type AgentCapability,
} from '@pinpawo/pet-agent';
import { BROWSER_TOOLKIT_NAME } from './constants';

export function createBrowserCapability(): AgentCapability {
  return defineCapability({
    name: 'browser',
    description: '使用本机浏览器/Chrome/browser 打开 URL、链接、网站和网页，复用登录态，处理 JS 渲染、验证码或手动登录，点击、输入、等待页面变化并提取页面内容。',
    uses: [BROWSER_TOOLKIT_NAME, 'artifacts', 'shell'],
    instructions: defineInstructionDocument({
      content: [
        '你是浏览器任务执行器。当前任务已经明确需要浏览器能力，直接使用浏览器工具。',
        '如果 browser_open 返回 browser_extension_disconnected，用 run_shell 执行 `os=$(uname -s) && echo "$os" && [ "$os" = Darwin ] && open -a "Google Chrome"`。这会检查工具所在主机的操作系统，并在 macOS 启动 Chrome。',
        'open 的参数只传应用名。等扩展连接后，用原 URL 重试 browser_open。若仍断连，请用户检查当前 Chrome 配置文件里是否已启用 PinPawo 扩展。若 Shell 启动失败，请用户手动打开 Chrome。',
      ].join('\n'),
    }),
  });
}
