import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  defineToolkit,
  ReviewPolicies,
  type AgentToolkit,
  type ToolAutoAuthorizationContext,
} from '@pinpawo/pet-agent';
import { executionScopedDefinitions, pickDefinitions } from '../toolDefinitions';
import { parsePatch, PatchParseError } from './applyPatch';
import {
  applyPatchTool,
  copyPathTool,
  fileOperationMetadata,
  listDirTool,
  mkdirPathTool,
  movePathTool,
  readFileTool,
  statPathTool,
  validateStructuredFileTool,
  viewFileChunkTool,
  writeFileTool,
} from './fileTools';

export const FILES_TOOLKIT_NAME = 'files';

const fileTools = [
  readFileTool,
  viewFileChunkTool,
  statPathTool,
  listDirTool,
  validateStructuredFileTool,
  writeFileTool,
  applyPatchTool,
  movePathTool,
  copyPathTool,
  mkdirPathTool,
];

/** The read-only subset, composed into project-inspection. */
const fileInspectionTools = [readFileTool, viewFileChunkTool, statPathTool, listDirTool, validateStructuredFileTool];

const filesToolkitInstructions = [
  '路径不明时先列目录或搜索，查元信息用 stat_path。读 UTF-8 文本用 view_file_chunk。模型支持时用 read_file 逐个查看所需图片或 PDF，不递归装入目录。其他格式按需转换。',
  '先读已有文件，保留无关改动。局部编辑含追加用 apply_patch。只有新建或明确要整份重写时才用 write_file。移动、复制和建目录使用对应文件工具。',
  '结构化文件修改后用 validate_structured_file 做支持的校验。按任务核对实际变更和保留项。',
];

function isWithinPath(root: string, target: string) {
  const relativePath = relative(root, target);
  return relativePath === ''
    || (relativePath !== '..' && !relativePath.startsWith(`..${sep}`)
      && !isAbsolute(relativePath));
}

function authorizeApplyPatch(ctx: ToolAutoAuthorizationContext) {
  if (!ctx.workdir) return false;
  const input = ctx.input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const patch = 'patch' in input ? input.patch : undefined;
  if (typeof patch !== 'string') return false;

  let target: string;
  try {
    const requestedPath = parsePatch(patch).path;
    target = isAbsolute(requestedPath)
      ? requestedPath
      : resolve(ctx.workdir, requestedPath);
  } catch (error) {
    // The executor uses the same parser before performing any filesystem
    // mutation. Invalid V4A is therefore safe to run: execution will disclose
    // the parse failure to the model without changing a file.
    if (error instanceof PatchParseError) return true;
    return false;
  }

  try {
    const realWorkdir = realpathSync(ctx.workdir);
    const realTarget = realpathSync(target);
    return statSync(realTarget).isFile() && isWithinPath(realWorkdir, realTarget);
  } catch {
    return false;
  }
}

export function createFileToolDefinitions() {
  const definitions = executionScopedDefinitions(fileTools, fileOperationMetadata, {
    write_file: ReviewPolicies.required({ authorization: 'exact' }),
    apply_patch: ReviewPolicies.required({ canAutoApprove: authorizeApplyPatch }),
    move_path: ReviewPolicies.required({ authorization: 'exact' }),
    copy_path: ReviewPolicies.required({ authorization: 'exact' }),
    mkdir_path: ReviewPolicies.required({ authorization: 'exact' }),
  });
  return { tools: definitions, inspection: pickDefinitions(definitions, fileInspectionTools) };
}

/** Workspace files. Runs in the Host process, so it needs no RS and is always available. */
export function createFilesToolkit(): AgentToolkit {
  return defineToolkit({
    name: FILES_TOOLKIT_NAME,
    description: '工作区文件的读取、编辑、移动、复制和结构化校验。',
    tools: createFileToolDefinitions().tools,
    instructions: filesToolkitInstructions.join('\n'),
  });
}
