import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { isLikelyImagePath } from '../media/image.js';
import { mediaHeaderKind, isLikelyMediaPath, MAX_ATTACHMENTS_PER_TURN } from '../media/media.js';
import { resolveHomeDir } from '../config/store.js';
import type { WorkspacePolicy } from '../security/policy.js';
import type { WorkspaceInfo } from '../types.js';

const run = promisify(execFile);

export function workspaceBucketId(workspaceRoot: string): string {
  const root = path.resolve(workspaceRoot);
  const name = path.basename(root).replace(/[^a-zA-Z0-9._-]+/g, '-') || 'root';
  const hash = createHash('sha1').update(root).digest('hex').slice(0, 8);
  return `${name}-${hash}`;
}

function findGitRoot(start: string): string | null {
  let dir = start;
  while (true) {
    if (existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function readText(file: string, limit: number): Promise<string | null> {
  try {
    if (!(await fs.stat(file)).isFile()) return null;
    const handle = await fs.open(file, 'r');
    try {
      const buffer = Buffer.alloc(limit);
      const { bytesRead } = await handle.read(buffer);
      const bytes = buffer.subarray(0, bytesRead);
      if (bytes.includes(0)) return null;
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: bytesRead === limit });
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export class WorkspaceContext {
  readonly workspaceRoot: string;
  private readonly homeDir: string;
  private readonly gitRoot: string | null;
  private cache?: { files: string[]; expires: number; limit: number };
  private revision = 0;

  constructor(options: { workspaceRoot?: string; homeDir?: string; detectGitRoot?: boolean } = {}) {
    const start = path.resolve(options.workspaceRoot ?? process.cwd());
    this.gitRoot = options.detectGitRoot === false
      ? (existsSync(path.join(start, '.git')) ? start : null)
      : findGitRoot(start);
    this.workspaceRoot = options.workspaceRoot !== undefined ? start : this.gitRoot ?? start;
    this.homeDir = resolveHomeDir(options.homeDir);
  }

  async inspect(): Promise<WorkspaceInfo> {
    const { workspaceRoot, gitRoot } = this;
    const info: WorkspaceInfo = {
      workspaceRoot,
      gitRoot,
      gitBranch: null,
      gitDirtyCount: 0,
      instructionFiles: [],
      instructionsText: '',
    };
    if (gitRoot) {
      const git = async (...args: string[]) => {
        try {
          const result = await run('git', args, { cwd: gitRoot, timeout: 1500, windowsHide: true });
          return result.stdout;
        } catch {
          return '';
        }
      };
      const head = await readText(path.join(gitRoot, '.git', 'HEAD'), 1024);
      const [branch, status] = await Promise.all([
        head?.match(/^ref: refs\/heads\/(.+)/)?.[1] ?? git('rev-parse', '--abbrev-ref', 'HEAD'),
        git('status', '--porcelain'),
      ]);
      info.gitBranch = branch.trim() || null;
      info.gitDirtyCount = status.split('\n').filter(Boolean).length;
    }

    const sections: string[] = [];
    const paths = new Set([
      path.join(this.homeDir, 'AGENTS.md'),
      path.join(workspaceRoot, 'AGENTS.md'),
      path.join(workspaceRoot, 'ALLMIND.md'),
    ]);
    for (const file of paths) {
      const content = await readText(file, 12 * 1024);
      if (content === null) continue;
      info.instructionFiles.push(file);
      sections.push(`## ${file}\n${content}`);
    }
    info.instructionsText = sections.join('\n\n');
    return info;
  }

  get mutationVersion(): number {
    return this.revision;
  }

  invalidateFileCache(): void {
    this.cache = undefined;
    this.revision += 1;
  }

  async listWorkspaceFiles(limit = 2000): Promise<string[]> {
    if (limit <= 0) return [];
    if (this.cache && this.cache.expires > Date.now() && this.cache.limit >= limit) {
      return this.cache.files.slice(0, limit);
    }
    const files: string[] = [];
    const skipped = new Set(['.git', 'node_modules', 'dist']);
    const visit = async (dir: string): Promise<void> => {
      const entries = await fs.readdir(path.join(this.workspaceRoot, dir), { withFileTypes: true });
      for (const entry of entries) {
        if (files.length >= limit) break;
        if (skipped.has(entry.name)) continue;
        const relative = path.posix.join(dir, entry.name);
        if (entry.isDirectory()) await visit(relative);
        else if (entry.isFile()) files.push(relative);
      }
    };
    await visit('');
    this.cache = { files, expires: Date.now() + 5000, limit };
    return files.slice();
  }

  async fuzzyMatchFiles(query: string, limit = 12): Promise<string[]> {
    const needle = query.replace(/^@/, '').toLowerCase();
    function score(file: string): number {
      const lower = file.toLowerCase();
      const base = path.posix.basename(lower);
      if (lower === needle || base === needle) return 5;
      if (lower.startsWith(needle)) return 4;
      if (base.startsWith(needle)) return 3;
      if (lower.includes(needle)) return 2;
      let cursor = 0;
      for (const char of needle) {
        cursor = lower.indexOf(char, cursor) + 1;
        if (!cursor) return 0;
      }
      return 1;
    }
    return (await this.listWorkspaceFiles())
      .map(file => ({ file, score: score(file) }))
      .filter(item => item.score)
      .sort((a, b) => b.score - a.score || a.file.length - b.file.length || a.file.localeCompare(b.file))
      .slice(0, limit)
      .map(item => item.file);
  }

  async expandAtFileMentions(input: string, policy: WorkspacePolicy) {
    const referencedFiles: string[] = [];
    const imageFiles: Array<{ absPath: string; relPath: string }> = [];
    const mediaFiles: typeof imageFiles = [];
    const blocks = [input];
    for (const match of input.matchAll(/(?:^|[^A-Za-z0-9._%+-])@(?:"([^"\n]+)"|([^\s<>"'(),;\]（）【】《》「」『』，、。！？；：“”‘’]+))/g)) {
      if (blocks.length > 5 && mediaFiles.length >= MAX_ATTACHMENTS_PER_TURN) break;
      const token = match[1] ?? match[2]!.replace(/[.:!?]+$/, '');
      const target = await policy.resolvePath(token, 'read').catch(() => null);
      if (!target || referencedFiles.includes(target.relPath)) continue;
      if (!(await fs.stat(target.absPath).catch(() => null))?.isFile()) continue;
      const kind = await mediaHeaderKind(target.absPath).catch(() => null);
      const content = kind ? null : await readText(target.absPath, 16 * 1024);
      if (content === null) {
        if ((kind || isLikelyMediaPath(target.absPath)) && mediaFiles.length < MAX_ATTACHMENTS_PER_TURN) {
          mediaFiles.push(target);
          if (kind === 'image' || (!kind && isLikelyImagePath(target.absPath))) imageFiles.push(target);
          referencedFiles.push(target.relPath);
        }
        continue;
      }
      if (blocks.length > 5) continue;
      referencedFiles.push(target.relPath);
      const name = target.relPath.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
      blocks.push(`<referenced_file path="${name}">\n${content}\n</referenced_file>`);
    }
    return { expandedText: blocks.join('\n\n'), referencedFiles, imageFiles, mediaFiles };
  }
}
