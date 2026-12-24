import type { PermissionMode, WorkspaceInfo } from './types.js';

const permissions: Record<PermissionMode, string> = {
  plan: 'Inspect files and propose changes. File writes and shell commands are disabled.',
  'auto-edit': 'Edit workspace files directly. Shell commands require approval unless read-only or preapproved.',
  ask: 'Request approval for every file change and every shell command.',
  'full-auto': 'Run commands and edit files directly within workspace policy.',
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
