import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isSafeReadOnlyShellCommand } from './approvals.js';
import { normalizePermissionMode } from '../types.js';
import type { PermissionMode, WorkspacePolicyOptions } from '../types.js';

export class WorkspacePolicy {
  private readonly workspaceRoot: string;
  private mode: PermissionMode;
  private readonly allowOutsideWorkspace: boolean;
  private readonly protectEnvFiles: boolean;

  constructor(options: WorkspacePolicyOptions = {}) {
    const resolved = path.resolve(options.workspaceRoot ?? process.cwd());
    try {
      this.workspaceRoot = fs.realpathSync.native(resolved);
    } catch {
      this.workspaceRoot = resolved;
    }
    this.mode = normalizePermissionMode(options.mode);
    this.allowOutsideWorkspace = options.allowOutsideWorkspace ?? false;
    this.protectEnvFiles = options.protectEnvFiles ?? true;
  }

  getWorkspaceRoot(): string { return this.workspaceRoot; }
  getMode(): PermissionMode { return this.mode; }
  setMode(mode: NonNullable<WorkspacePolicyOptions['mode']>): void {
    this.mode = normalizePermissionMode(mode);
  }
  isAllowOutsideWorkspace(): boolean { return this.allowOutsideWorkspace || this.mode === 'full-access'; }

  async resolvePath(
    rawPath: string,
    intent: 'read' | 'write',
  ): Promise<{ absPath: string; relPath: string }> {
    if (!rawPath.trim()) throw new Error('Path cannot be empty.');
    if (intent === 'write' && this.mode === 'read-only') {
      throw new Error('Permission denied (mode=read-only): write operations are disabled. Surface the proposed change or ask the user to run /permissions workspace-write.');
    }

    const requested = path.resolve(this.workspaceRoot, rawPath);
    let cursor = requested;
    const trailing: string[] = [];
    while (true) {
      try {
        await fsp.lstat(cursor);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const parent = path.dirname(cursor);
        if (parent === cursor) break;
        trailing.unshift(path.basename(cursor));
        cursor = parent;
      }
    }

    const canonical = await fsp.realpath(cursor);
    const absPath = path.resolve(canonical, ...trailing);
    const normalizeDrive = (value: string): string => process.platform === 'win32'
      ? value.replace(/^([a-z]):/i, (_match, drive: string) => `${drive.toUpperCase()}:`)
      : value;
    const rel = path.relative(normalizeDrive(this.workspaceRoot), normalizeDrive(absPath));
    const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    if (outside && !this.isAllowOutsideWorkspace()) {
      throw new Error(`Permission denied: path is outside workspace: ${rawPath}`);
    }
    const relPath = rel.split(path.sep).join('/') || '.';
    if (intent === 'write' && relPath.toLowerCase().split('/').includes('.git')) {
      throw new Error('Permission denied: writes inside .git are blocked.');
    }
    const basename = path.basename(absPath).toLowerCase();
    const allowedEnvFiles = ['.env.example', '.env.sample', '.env.template'];
    const protectedEnv = basename === '.env'
      || (basename.startsWith('.env.') && !allowedEnvFiles.includes(basename));
    if (this.protectEnvFiles && protectedEnv) {
      throw new Error(`Permission denied: protected environment secret file ${relPath}.`);
    }
    return { absPath, relPath };
  }

  async assertShellAllowed(command: string, rawCwd?: string): Promise<{ cwd: string; relCwd: string }> {
    if (!command.trim()) throw new Error('Shell command cannot be empty.');
    const catastrophic = /rm\s+-r[fF].*\s\/($|\s)|rm\s+-f[rR].*\s\/($|\s)|format-volume|clear-disk|(?:rd|rmdir)\s+\/s\s+\/q\s+c:\\|mkfs\.|dd\s+if=.*\s+of=\/dev\//i;
    if (catastrophic.test(command)) {
      throw new Error('Permission denied: catastrophic host-wiping command pattern detected.');
    }
    if (this.mode === 'read-only' && !isSafeReadOnlyShellCommand(command)) {
      throw new Error('Permission denied (mode=read-only): only safe read-only shell commands are allowed. Surface the suggested command or ask the user to run /permissions workspace-write.');
    }
    const resolved = await this.resolvePath(rawCwd ?? '.', 'read');
    if (!(await fsp.stat(resolved.absPath)).isDirectory()) {
      throw new Error(`Shell cwd is not a directory: ${resolved.relPath}`);
    }
    return { cwd: resolved.absPath, relCwd: resolved.relPath };
  }
}
