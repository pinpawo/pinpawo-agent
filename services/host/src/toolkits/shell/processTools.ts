import { tool, type StructuredTool, type ToolRuntime } from '@langchain/core/tools';
import { z } from 'zod';
import type { ToolOperationMetadata } from '@pinpawo/pet-agent';
import { readRecord, readString } from '../operationMetadata';
import { requireAgentSession } from '../executionContext';
import type { ShellProcessSnapshot, ShellRS } from '../shellRS/shellRS';
import { truncateShellOutput } from './shellTools';

/**
 * Tools for managed tasks explicitly launched by `start_process`.
 *
 * They address the ShellRS logical session of the calling Agent session, so
 * any run or delegation of that session can follow, stop or list what an
 * earlier one started; another session's processes are out of reach.
 */

const DEFAULT_WAIT_SECONDS = 30;
const MAX_WAIT_SECONDS = 600;

export const WAIT_PROCESS_TOOL_NAME = 'wait_process';
export const TERMINATE_PROCESS_TOOL_NAME = 'terminate_process';
export const LIST_PROCESSES_TOOL_NAME = 'list_processes';

function describeStatus(record: ShellProcessSnapshot) {
  if (record.status === 'running') return 'still running';
  if (record.status === 'terminated') return 'terminated';
  return record.exitCode === null
    ? 'finished'
    : `exited with code ${record.exitCode.toString()}`;
}

function renderOutput(stdout: string, stderr: string) {
  const out = truncateShellOutput(stdout.trimEnd());
  const err = truncateShellOutput(stderr.trimEnd());
  const sections = [
    out || '(no new output)',
    err ? `--- stderr ---\n${err}` : '',
  ];
  return sections.filter(Boolean).join('\n');
}

function formatProcessError(err: unknown) {
  return `Error: ${err instanceof Error ? err.message : String(err)}`;
}

export function createProcessTools(shell: ShellRS): StructuredTool[] {
  const waitProcessTool = tool(
    async (
      { processId, waitSeconds }: { processId: string; waitSeconds?: number },
      runtime: ToolRuntime,
    ) => {
      try {
        const sessionId = requireAgentSession(runtime);
        const seconds = Math.min(
          Math.max(1, Math.floor(waitSeconds ?? DEFAULT_WAIT_SECONDS)),
          MAX_WAIT_SECONDS,
        );
        const result = await shell.wait(sessionId, processId, seconds * 1000);
        const header = `Process ${processId} is ${describeStatus(result.process)}.`;
        const hint = result.process.status === 'running'
          ? `\nCall ${WAIT_PROCESS_TOOL_NAME} again to keep waiting,`
            + ` or ${TERMINATE_PROCESS_TOOL_NAME} to stop it.`
          : '';
        return `${header}${hint}\n${renderOutput(result.stdout, result.stderr)}`;
      } catch (err) {
        return formatProcessError(err);
      }
    },
    {
      name: WAIT_PROCESS_TOOL_NAME,
      description: '按当前会话的 processId 取进程状态和自上次查看以来的新增输出。仍在运行时可继续等待。无新增输出只说明这次没有新内容，结合该编号的先前输出、终态和退出码判断结果。',
      schema: z.object({
        processId: z.string().min(1).describe('start_process 返回的进程 id'),
        waitSeconds: z.number().int().positive().max(MAX_WAIT_SECONDS).optional()
          .describe(`最多等待多少秒后返回当前进度，默认 ${DEFAULT_WAIT_SECONDS.toString()}`),
      }),
    },
  );

  const terminateProcessTool = tool(
    async ({ processId }: { processId: string }, runtime: ToolRuntime) => {
      try {
        const record = await shell.terminate(requireAgentSession(runtime), processId);
        return `Process ${processId} is ${describeStatus(record)}.`;
      } catch (err) {
        return formatProcessError(err);
      }
    },
    {
      name: TERMINATE_PROCESS_TOOL_NAME,
      description: '按 processId 停止本会话的托管进程及其子进程。先确认对象和停止意图，按返回状态确认结果。',
      schema: z.object({
        processId: z.string().min(1).describe('start_process 返回的进程 id'),
      }),
    },
  );

  const listProcessesTool = tool(
    async (_input: Record<string, never>, runtime: ToolRuntime) => {
      try {
        const records = await shell.list(requireAgentSession(runtime));
        if (records.length === 0) return 'No background processes.';
        return records
          .map((record) => `${record.processId}  ${describeStatus(record)}  ${record.command}`)
          .join('\n');
      } catch (err) {
        return formatProcessError(err);
      }
    },
    {
      name: LIST_PROCESSES_TOOL_NAME,
      description: '列出本会话托管进程的编号、命令和状态，可用于找回任务。列表不含完整诊断输出。',
      schema: z.object({}),
    },
  );

  return [waitProcessTool, terminateProcessTool, listProcessesTool];
}

export const processOperationMetadata: Record<string, ToolOperationMetadata> = {
  [WAIT_PROCESS_TOOL_NAME]: {
    title: '等待进程',
    summarize: (input) => ({
      target: readString(readRecord(input), 'processId'),
    }),
  },
  [TERMINATE_PROCESS_TOOL_NAME]: {
    title: '终止进程',
    summarize: (input) => ({
      target: readString(readRecord(input), 'processId'),
    }),
  },
  [LIST_PROCESSES_TOOL_NAME]: {
    title: '列出后台进程',
  },
};
