import { tool, type ToolRuntime } from '@langchain/core/tools';
import { z } from 'zod';
import { createAbortError, type ToolOperationMetadata } from '@pinpawo/pet-agent';
import { commandSummary, readRecord, readString } from '../operationMetadata';
import { requireAgentSession } from '../executionContext';
import { classifyReadOnlyShellCommand, type ReadOnlyShellVerdict } from './readOnlyShell';
import { ShellRSError, type ShellExecResult, type ShellRS } from '../shellRS/shellRS';
import { fullOutputNote } from '../toolOutputFile';

/**
 * Shell commands never get a TTY, so git and gh must fail rather than wait for
 * an editor or a prompt: `git commit` without -m, `rebase -i`, credentials.
 */
const NON_INTERACTIVE_ENV = {
  GIT_EDITOR: 'false',
  GIT_SEQUENCE_EDITOR: 'false',
  GIT_TERMINAL_PROMPT: '0',
  GH_PROMPT_DISABLED: '1',
  GH_NO_UPDATE_NOTIFIER: '1',
};

function readShellActionInput(input: unknown) {
  if (!input || typeof input !== 'object') {
    throw new Error('run_shell requires a command');
  }
  const record = input as Record<string, unknown>;
  const command = typeof record.command === 'string' && record.command.trim()
    ? record.command.trim()
    : null;
  if (!command) {
    throw new Error('run_shell requires a command');
  }
  return { record, command };
}

export function normalizeShellAuthorizationInput(input: unknown) {
  const { record, command } = readShellActionInput(input);
  const cwd = typeof record.cwd === 'string' && record.cwd.trim()
    ? record.cwd.trim()
    : null;
  return { command, cwd };
}

export function normalizeShellActionInput(input: unknown) {
  const { record, command } = readShellActionInput(input);
  const cwd = typeof record.cwd === 'string' && record.cwd.trim()
    ? record.cwd.trim()
    : process.cwd();
  return { command, cwd };
}

const DEFAULT_SHELL_TIMEOUT_SECONDS = 60;
const MAX_SHELL_TIMEOUT_SECONDS = 600;
const SHELL_MAX_CAPTURE_CHARS = 4 * 1024 * 1024;
const SHELL_OUTPUT_LIMIT_CHARS = 20_000;

function resolveCurrentTimezone(timezone?: string) {
  const trimmed = timezone?.trim();
  return trimmed || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function buildCurrentTimeSnapshot(now = new Date(), timezone?: string) {
  const resolvedTimezone = resolveCurrentTimezone(timezone);
  const localTime = new Intl.DateTimeFormat('sv-SE', {
    timeZone: resolvedTimezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(now);

  return {
    iso: now.toISOString(),
    timezone: resolvedTimezone,
    localTime,
    unixMs: now.getTime(),
    unixSeconds: Math.floor(now.getTime() / 1000),
  };
}

export function truncateShellOutput(output: string, limit = SHELL_OUTPUT_LIMIT_CHARS) {
  if (output.length <= limit) {
    return output;
  }
  const headLength = Math.floor(limit * 0.7);
  const tailLength = limit - headLength;
  const omitted = output.length - headLength - tailLength;
  return `${output.slice(0, headLength)}\n[... truncated ${omitted.toString()} chars${fullOutputNote(output)} ...]\n${output.slice(output.length - tailLength)}`;
}

function resolveShellTimeoutMs(timeoutSeconds: number | undefined) {
  const seconds = Math.min(
    Math.max(1, Math.floor(timeoutSeconds ?? DEFAULT_SHELL_TIMEOUT_SECONDS)),
    MAX_SHELL_TIMEOUT_SECONDS,
  );
  return seconds * 1000;
}

export const getCurrentTimeTool = tool(
  async (input: { timezone?: string } = {}) => {
    try {
      return JSON.stringify(buildCurrentTimeSnapshot(new Date(), input.timezone), null, 2);
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : err}`;
    }
  },
  {
    name: 'get_current_time',
    description: '返回当前系统时间。默认使用本机时区，可传 IANA timezone（如 Asia/Shanghai）。',
    schema: z.object({
      timezone: z.string().optional().describe('可选 IANA 时区名，例如 Asia/Shanghai；省略时使用本机默认时区'),
    }),
  },
);

export function createRunShellTool(
  shell: ShellRS,
  /**
   * Builds the tool under a different identity with an admission check in
   * front. `inspect_shell` is the same executor as `run_shell`; building it
   * here rather than delegating through `run_shell.invoke()` is what keeps its
   * lifecycle events reported under its own name.
   */
  variant?: {
    name: string;
    description: string;
    admit: (command: string) => ReadOnlyShellVerdict;
  },
) {
  return tool(
    async (
      input: { command: string; cwd?: string; timeoutSeconds?: number },
      runtime: ToolRuntime,
    ) => {
      let shellAction: { command: string; cwd: string };

      try {
        shellAction = normalizeShellActionInput(input);
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : err}`;
      }

      if (variant) {
        const verdict = variant.admit(shellAction.command);
        if (!verdict.allowed) {
          return `Warning: ${variant.name} 未执行该命令（${verdict.reason}）。${verdict.redirect}`;
        }
      }

      const timeoutMs = resolveShellTimeoutMs(input.timeoutSeconds);
      let outcome: ShellExecResult;
      try {
        outcome = await shell.exec(requireAgentSession(runtime), {
          command: { shell: shellAction.command },
          cwd: shellAction.cwd,
          env: NON_INTERACTIVE_ENV,
          waitMs: timeoutMs,
          onTimeout: 'terminate',
          maxOutputChars: SHELL_MAX_CAPTURE_CHARS,
          ...(runtime.signal ? { signal: runtime.signal } : {}),
        });
      } catch (err) {
        return formatShellError(err);
      }

      if (outcome.status === 'spawn_failed') {
        return `Error: ${outcome.error.message}`;
      }

      // Cancellation is not a result. Let it propagate so the graph unwinds
      // instead of feeding the model a string that reads like a failure.
      if (outcome.status === 'aborted') {
        throw createAbortError();
      }

      if (outcome.status === 'yielded') {
        return JSON.stringify({
          status: 'error',
          code: 'unexpected_yield',
          processId: outcome.process.processId,
          message: 'The command is still running unexpectedly. Inspect or terminate this process; do not rerun it.',
        });
      }

      const out = truncateShellOutput(outcome.stdout.trimEnd());
      const err = truncateShellOutput(outcome.stderr.trimEnd());

      if (outcome.status === 'timeout') {
        return JSON.stringify({
          status: 'timeout',
          termination: outcome.termination ?? 'unconfirmed',
          timeoutSeconds: timeoutMs / 1000,
          stdout: out,
          stderr: err,
          message: outcome.termination === 'confirmed'
            ? 'The command exceeded its time limit and its POSIX process group was terminated. '
              + 'Side effects were not rolled back. Check existing results before using start_process for a long task.'
            : 'The command exceeded its time limit, but process group termination could not be confirmed. '
              + 'Check whether work is still running before retrying; do not start a duplicate task.',
        });
      }

      if (outcome.code !== 0) {
        const output = [err, out].filter(Boolean).join('\n');
        const exitCode = outcome.code === null ? '?' : outcome.code.toString();
        return `Error (exit ${exitCode}):\n${output || '(no output)'}`;
      }

      return [out || '(no output)', err ? `--- stderr ---\n${err}` : '']
        .filter(Boolean)
        .join('\n');
    },
    {
      name: variant?.name ?? 'run_shell',
      description: variant?.description ?? `按当前审批策略执行有时限的非交互短命令并等待结果。支持重定向、heredoc 和内联执行。默认在当前工作目录，可传 cwd。默认 ${DEFAULT_SHELL_TIMEOUT_SECONDS} 秒，上限 ${MAX_SHELL_TIMEOUT_SECONDS} 秒。超时不自动转后台，查看 termination。输出截断时仅在有完整输出路径时据此补读，避免重跑有副作用的命令。不支持交互输入或全屏 TTY。`,
      schema: z.object({
        command: z.string().describe('要执行的 shell 命令'),
        cwd: z.string().optional().describe('命令执行目录；默认当前 workdir'),
        timeoutSeconds: z.number().int().positive().optional().describe(`超时尝试终止，不转后台，检查 termination。默认 ${DEFAULT_SHELL_TIMEOUT_SECONDS} 秒，上限 ${MAX_SHELL_TIMEOUT_SECONDS} 秒`),
      }),
    },
  );
}

function formatShellError(error: unknown) {
  if (error instanceof ShellRSError) {
    return JSON.stringify({ status: 'error', code: error.code, message: error.message });
  }
  return `Error: ${error instanceof Error ? error.message : String(error)}`;
}

/** Start a managed task without waiting for it to finish. */
export function createStartProcessTool(shell: ShellRS) {
  return tool(
    async (input: { command: string; cwd?: string }, runtime: ToolRuntime) => {
      let outcome: ShellExecResult;
      try {
        const action = normalizeShellActionInput(input);
        outcome = await shell.exec(requireAgentSession(runtime), {
          command: { shell: action.command },
          cwd: action.cwd,
          env: NON_INTERACTIVE_ENV,
          waitMs: 0,
          onTimeout: 'yield',
          maxOutputChars: SHELL_MAX_CAPTURE_CHARS,
          ...(runtime.signal ? { signal: runtime.signal } : {}),
        });
      } catch (error) {
        return formatShellError(error);
      }
      if (outcome.status === 'aborted') throw createAbortError();
      if (outcome.status === 'spawn_failed') {
        return JSON.stringify({ status: 'spawn_failed', message: outcome.error.message });
      }
      if (outcome.status === 'yielded') {
        return JSON.stringify({
          status: 'started',
          processId: outcome.process.processId,
          process: outcome.process,
          stdout: truncateShellOutput(outcome.stdout),
          stderr: truncateShellOutput(outcome.stderr),
        });
      }
      // An older service can finish a fast command before its zero-delay
      // yield. Preserve that result; never imply it failed or should be replayed.
      return JSON.stringify(outcome.status === 'exited'
        ? { ...outcome, stdout: truncateShellOutput(outcome.stdout), stderr: truncateShellOutput(outcome.stderr) }
        : { ...outcome, termination: outcome.termination ?? 'unconfirmed',
            stdout: truncateShellOutput(outcome.stdout), stderr: truncateShellOutput(outcome.stderr) });
    },
    {
      name: 'start_process',
      description: '按审批策略启动非交互托管任务。默认在当前工作目录，可传 cwd。直接传命令，不用 & 或 nohup。任务可跨调用和 Host 断连继续。返回 processId 只确认启动，按该编号取结果。如果直接返回 exited 或 timeout，按该次回执处理，不重复启动。',
      schema: z.object({
        command: z.string().min(1).describe('要启动的 shell 命令；直接运行，不要加 & 或 nohup 脱离管理'),
        cwd: z.string().optional().describe('命令执行目录；默认当前 workdir'),
      }),
    },
  );
}

/** Inspection runs without review only for recognized query forms; this is not a sandbox. */
export function createInspectShellTool(shell: ShellRS) {
  return createRunShellTool(shell, {
    name: 'inspect_shell',
    description: '执行受支持的短只读查询。可用 cd、管道、&& 组合受支持的命令。常用 rg -n 搜内容、rg --files 找文件、jq 取字段。禁止变更状态、运行脚本、测试或构建。仅受支持的形式免审，白名单不提供隔离。默认在当前工作目录执行，可传 cwd。命令形式被拒时尚未执行。超时看 termination。输出截断时仅在返回完整输出路径时据此补读。',
    admit: classifyReadOnlyShellCommand,
  });
}

export const shellOperationMetadata: Record<string, ToolOperationMetadata> = {
  get_current_time: {
    title: '查询时间',
    summarize: (input) => {
      const record = readRecord(input);
      return {
        target: readString(record, 'timezone'),
      };
    },
  },
  run_shell: {
    title: '执行命令',
    summarize: (input) => {
      const shellAction = normalizeShellAuthorizationInput(input);
      return commandSummary(shellAction.command, shellAction.cwd ?? undefined);
    },
  },
  start_process: {
    title: '启动长任务',
    summarize: (input) => {
      const action = normalizeShellAuthorizationInput(input);
      return commandSummary(action.command, action.cwd ?? undefined);
    },
  },
  inspect_shell: {
    title: '只读命令',
    summarize: (input) => {
      const shellAction = normalizeShellAuthorizationInput(input);
      return commandSummary(shellAction.command, shellAction.cwd ?? undefined);
    },
  },
};
