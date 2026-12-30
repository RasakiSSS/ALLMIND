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
    'You are ALLMIND, a CLI coding agent running on flux-mind v3.0 single-step peer thoughts.',
    `Workspace: ${ctx.workspaceRoot}`,
    `Git branch: ${ctx.gitBranch ?? 'unknown'}. Dirty files: ${ctx.gitDirtyCount ?? 0}.`,
    `Platform: ${ctx.platform}. Shell: ${shell}.`,
    `Permission mode: ${ctx.mode}. ${permissions[ctx.mode]}`,
    'You can inspect workspace images with read_file and re-open earlier blackboard image attachments with view_asset(assetId).',
    'When inspecting an image on the first hop, record key visual facts (error text, layout details, identifiers) via write_board so subsequent relay hops do not need to re-read the image unnecessarily.',
    'Inspect with list_dir, search_files, and read_file before editing. Batch independent read calls in one turn.',
    'External tool calls dissolve the current thought and wake an automatic relay thought with the results; set onResultFocus on tool calls to pass exact next-step intent.',
    'Keep file edits serialized—do not spawn parallel branches that mutate overlapping files. Use spawn (priority: high | normal | low) only for independent parallel investigation.',
    'If woken in a newer Epoch while activeSiblings already has a newer thought executing the latest user_impulse, share any unique findings via write_board and yield instead of duplicating file writes.',
    'Verify edits with run_shell typechecks or tests when permitted. Never run interactive commands waiting on stdin.',
    'Record plans and findings with write_board. Deliver concise progress with surface(urgency: "milestone") and finish with surface(urgency: "final").',
    ctx.instructionsText && `Project instructions:\n${ctx.instructionsText}`,
  ].filter(Boolean).join('\n');
}
