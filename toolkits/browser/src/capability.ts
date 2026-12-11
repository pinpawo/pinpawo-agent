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
      content: 'Carry out the assigned browser task.\n' +
        'If `browser_open` fails because the extension is disconnected, use Shell to try to start Chrome in a way that suits the current system. Retry after the extension connects.',
    }),
  });
}
