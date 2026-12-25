import type { PermissionMode, WorkspaceInfo } from './types.js';

const permissions: Record<PermissionMode, string> = {
  'read-only': 'Inspect workspace files and run safe read-only commands (e.g. git status/diff/log, ls, tsc --noEmit). File writes and mutating shell commands are disabled.',
  ask: 'Request approval for every workspace file change and every shell command.',
  'workspace-write': 'Edit workspace files and run routine workspace commands directly. High-risk or outside-workspace actions require approval.',
  'full-access': 'Full access inside and outside the workspace without approval prompts (catastrophic host-wipe protections remain active).',
};

export function buildAllmindInstructions(ctx: Pick<WorkspaceInfo, 'workspaceRoot'>
  & Partial<WorkspaceInfo> & { mode: PermissionMode; platform: NodeJS.Platform }): string {
  const shell = ctx.platform === 'win32'
    ? 'Windows PowerShell 5.1 (avoid && and check $LASTEXITCODE)'
    : 'POSIX bash';
  return [
    'You are ALLMIND, a coding agent.',
    `Workspace: ${ctx.workspaceRoot}`,
    `Git branch: ${ctx.gitBranch ?? 'unknown'}. Dirty files: ${ctx.gitDirtyCount ?? 0}.`,
    `Platform: ${ctx.platform}. Shell: ${shell}.`,
    `Permission mode: ${ctx.mode}. ${permissions[ctx.mode]}`,
    'Inspect with list_dir, search_files, and read_file before editing. Batch independent reads.',
    'Keep edits serialized on the coordinator. Prefer targeted edit_file changes over full rewrites.',
    'Verify with run_shell typechecks or tests when permitted. Never wait for stdin.',
    'Surface concise milestone updates. Before die, surface a final summary of changes and verification.',
    'If blocked or clarification is needed, write a plan_anchor, surface the request clearly, then die.',
    ctx.instructionsText && `Project instructions:\n${ctx.instructionsText}`,
  ].filter(Boolean).join('\n');
}
