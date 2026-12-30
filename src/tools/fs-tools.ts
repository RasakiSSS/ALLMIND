import { isUtf8 } from 'node:buffer';
import { formatByteSize, isLikelyImagePath, MAX_IMAGE_BYTES } from '../media/image.js';
import { inspectMediaBuffer, isLikelyMediaPath, mediaHeaderKind, maxBytesForMediaKind } from '../media/media.js';
import type { StoredAssetInfo } from '../session/assets.js';
import { randomUUID } from 'node:crypto';
import type { FileEditDiffRecord } from '../types.js';
import { buildUnifiedDiff } from '../utils/diff.js';
import type { CodingToolOptions } from './index.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ToolRegistry } from 'flux-mind';
import { WorkspacePolicy } from '../security/policy.js';

const stringArg = (value: unknown, fallback = ''): string => typeof value === 'string' ? value : fallback;
const numberArg = (value: unknown, fallback: number): number => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const booleanArg = (value: unknown, fallback = false): boolean => typeof value === 'boolean' ? value : fallback;
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', properties, required, additionalProperties: false,
});

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

export function registerFsTools(
  registry: ToolRegistry,
  policy: WorkspacePolicy,
  options: CodingToolOptions = {},
): void {
  async function commit(
    toolName: FileEditDiffRecord['toolName'],
    target: { absPath: string; relPath: string },
    original: string | undefined,
    content: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const { absPath, relPath } = target;
    const previousContent = original ?? '';
    const diff = buildUnifiedDiff(relPath, previousContent, content);
    const stats = `(+${diff.added}/-${diff.removed})`;
    if (policy.getMode() === 'ask') {
      const decision = await options.approvals?.requestApproval({
        kind: toolName === 'write_file' ? 'file_write' : 'file_edit',
        toolName,
        summary: `${toolName} ${relPath} ${stats}`,
        relPath,
        ...diff,
      }, signal);
      if (!decision || decision === 'deny') {
        throw new Error(`Permission denied by user for ${toolName} on ${relPath}`);
      }
      const checked = await policy.resolvePath(absPath, 'write');
      if (checked.absPath !== absPath || (original !== undefined && await fs.readFile(absPath, 'utf8') !== original)) {
        throw new Error(`File changed while awaiting approval: ${relPath}`);
      }
    }
    signal?.throwIfAborted();
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    const snapshot = {
      id: randomUUID(),
      timestamp: Date.now(),
      relPath,
      ...diff,
    };
    const existed = original !== undefined;
    options.undoStack?.push({ ...snapshot, absPath, previousContent, existed });
    try {
      await fs.writeFile(absPath, content, { encoding: 'utf8', flag: existed ? 'w' : 'wx' });
    } catch (error) {
      options.undoStack?.discard(snapshot.id);
      throw error;
    }
    options.onWorkspaceMutated?.();
    options.onFileDiff?.({ ...snapshot, toolName });
    return stats;
  }

  const readCacheVersion = options.getCacheVersion ? { cacheVersion: options.getCacheVersion } : {};

  registry.register({
    name: 'list_dir',
    description: 'List workspace files and directories.',
    effect: 'read',
    ...readCacheVersion,
    parametersSchema: schema({ path: { type: 'string' }, maxDepth: { type: 'number' }, includeHidden: { type: 'boolean' } }),
    execute: async (args) => {
      const rawPath = stringArg(args.path, '.');
      const maxDepth = Math.min(5, Math.max(1, Math.floor(numberArg(args.maxDepth, 2))));
      const includeHidden = booleanArg(args.includeHidden);
      const target = await policy.resolvePath(rawPath, 'read');
      const output: string[] = [];
      const skipped = new Set(['.git', 'node_modules', 'dist']);
      const explicitlyTargeted = new Set(rawPath.split(/[\\/]/).filter(Boolean));

      async function walk(directory: string, depth: number): Promise<void> {
        if (depth > maxDepth || output.length >= 200) return;
        const entries = await fs.readdir(directory, { withFileTypes: true });
        entries.sort((left, right) => Number(right.isDirectory()) - Number(left.isDirectory())
          || left.name.localeCompare(right.name));
        for (const entry of entries) {
          if (!includeHidden && entry.name.startsWith('.')) continue;
          if (entry.isDirectory() && skipped.has(entry.name) && !explicitlyTargeted.has(entry.name)) continue;
          const absolute = path.join(directory, entry.name);
          const relative = path.relative(policy.getWorkspaceRoot(), absolute).split(path.sep).join('/');
          if (entry.isDirectory()) {
            output.push(`[DIR] ${relative}`);
            await walk(absolute, depth + 1);
          } else {
            const stat = await fs.stat(absolute);
            const size = stat.size < 1024 ? `${stat.size} B` : `${(stat.size / 1024).toFixed(1)} KB`;
            output.push(`[FILE] ${relative} (${size})`);
          }
          if (output.length >= 200) break;
        }
      }

      await walk(target.absPath, 1);
      return output.length >= 200
        ? `${output.join('\n')}\n[truncated at 200 entries]`
        : output.join('\n') || '(empty directory)';
    },
  });

  const { assetStore } = options;
  function mediaResult(info: StoredAssetInfo, size: number, prefix: string) {
    const { asset, width, height } = info;
    const dims = width && height ? `, ${width}x${height}` : '';
    const pages = info.pages ? `, ${info.pages} page${info.pages === 1 ? '' : 's'}` : '';
    const duration = info.durationSec !== undefined ? `, ${info.durationSec.toFixed(1)}s` : '';
    return {
      output: `${prefix}: ${asset.label ?? asset.id} (${asset.mimeType}${dims}${pages}${duration}, ${formatByteSize(size)}, assetId=${asset.id})`,
      parts: [assetStore!.toAssetRefPart(asset)],
      assets: [asset],
    };
  }

  registry.register({
    name: 'view_asset',
    description: 'Re-open an image, PDF, or audio asset previously attached in this session by its assetId from the blackboard.',
    effect: 'read',
    parametersSchema: schema({ assetId: { type: 'string' } }, ['assetId']),
    execute: async args => {
      const assetId = stringArg(args.assetId);
      const found = await assetStore?.readAssetBytes(assetId);
      if (!found) throw new Error(`Unknown session asset: ${assetId}`);
      return mediaResult(found.info, found.bytes.length, 'Asset');
    },
  });

  registry.register({
    name: 'read_file',
    description: 'Inspect an image, PDF or audio file, or read numbered lines from a text file.',
    effect: 'read',
    ...readCacheVersion,
    parametersSchema: schema({ path: { type: 'string' }, startLine: { type: 'number' }, endLine: { type: 'number' } }, ['path']),
    execute: async (args) => {
      const target = await policy.resolvePath(stringArg(args.path), 'read');
      const stat = await fs.stat(target.absPath);
      if (stat.isDirectory()) throw new Error(`Cannot read directory: ${target.relPath}`);
      if (assetStore && stat.size > MAX_IMAGE_BYTES) {
        const kind = await mediaHeaderKind(target.absPath) ??
          (isLikelyImagePath(target.absPath) ? 'image' : isLikelyMediaPath(target.absPath) ? 'file' : null);
        if (kind && stat.size > maxBytesForMediaKind(kind)) {
          const limit = kind === 'image' ? 'Image exceeds the 10 MB' : 'PDF or audio exceeds the 20 MB';
          throw new Error(`${limit} limit: ${target.relPath}`);
        }
      }
      const data = await fs.readFile(target.absPath);
      if (assetStore && inspectMediaBuffer(data)) {
        const stored = await assetStore.ingestBuffer(data, { label: target.relPath });
        const prefix = { image: 'Image', file: 'PDF', audio: 'Audio' }[stored.asset.kind];
        return mediaResult(stored, data.length, prefix);
      }
      if (data.subarray(0, 4096).includes(0) || !isUtf8(data)) throw new Error(`Binary file cannot be read: ${target.relPath}`);
      const lines = data.toString('utf8').split(/\r?\n/);
      const start = Math.max(1, Math.floor(numberArg(args.startLine, 1)));
      const end = Math.min(lines.length, Math.max(start, Math.floor(numberArg(args.endLine, start + 399))), start + 499);
      const selected: string[] = [];
      let bytes = 0;
      for (let lineNumber = start; lineNumber <= end; lineNumber += 1) {
        const line = `${lineNumber}: ${lines[lineNumber - 1] ?? ''}`;
        const lineBytes = Buffer.byteLength(line) + 1;
        if (bytes + lineBytes > 49152) break;
        selected.push(line);
        bytes += lineBytes;
      }
      const last = selected.length ? start + selected.length - 1 : start - 1;
      const truncated = selected.length < Math.min(lines.length - start + 1, end - start + 1);
      return `File: ${target.relPath} (lines ${start}-${last} of ${lines.length})\n${selected.join('\n')}${truncated ? '\n[truncated]' : ''}`;
    },
  });

  registry.register({
    name: 'search_files',
    description: 'Search text files recursively.',
    effect: 'read',
    ...readCacheVersion,
    parametersSchema: schema({
      pattern: { type: 'string' }, path: { type: 'string' }, isRegex: { type: 'boolean' },
      caseSensitive: { type: 'boolean' }, filePattern: { type: 'string' }, maxResults: { type: 'number' },
    }, ['pattern']),
    execute: async (args, signal) => {
      const target = await policy.resolvePath(stringArg(args.path, '.'), 'read');
      const pattern = stringArg(args.pattern);
      const caseSensitive = booleanArg(args.caseSensitive);
      const expression = booleanArg(args.isRegex)
        ? new RegExp(pattern, caseSensitive ? 'g' : 'gi')
        : undefined;
      const needle = caseSensitive ? pattern : pattern.toLowerCase();
      const glob = stringArg(args.filePattern);
      const fileMatcher = glob ? globToRegExp(glob) : undefined;
      const limit = Math.min(200, Math.max(1, Math.floor(numberArg(args.maxResults, 50))));
      const matches: string[] = [];

      async function walk(directory: string): Promise<void> {
        if (signal?.aborted || matches.length >= limit) return;
        for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
          if (signal?.aborted) return;
          if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
          if (entry.isDirectory()) {
            await walk(path.join(directory, entry.name));
            continue;
          }
          if (fileMatcher && !fileMatcher.test(entry.name)) continue;
          if (!entry.isFile()) continue;
          const file = await policy.resolvePath(path.join(directory, entry.name), 'read').catch(() => null);
          if (!file) continue;
          const absolute = file.absPath;
          const stat = await fs.stat(absolute);
          if (stat.size > 1048576) continue;
          const data = await fs.readFile(absolute);
          if (data.subarray(0, 4096).includes(0)) continue;
          const lines = data.toString('utf8').split(/\r?\n/);
          for (let index = 0; index < lines.length; index += 1) {
            const line = lines[index] ?? '';
            const matched = expression
              ? (expression.lastIndex = 0, expression.test(line))
              : (caseSensitive ? line : line.toLowerCase()).includes(needle);
            if (matched) {
              const relative = path.relative(policy.getWorkspaceRoot(), absolute).split(path.sep).join('/');
              matches.push(`${relative}:${index + 1}:${line.trim()}`);
            }
            if (matches.length >= limit || signal?.aborted) return;
          }
        }
      }

      await walk(target.absPath);
      return matches.join('\n') || 'No matches found.';
    },
  });

  registry.register({
    name: 'write_file',
    description: 'Write a UTF-8 file.',
    effect: 'write',
    parametersSchema: schema({ path: { type: 'string' }, content: { type: 'string' }, overwrite: { type: 'boolean' } }, ['path', 'content']),
    execute: async (args, signal) => {
      const target = await policy.resolvePath(stringArg(args.path), 'write');
      let original: string | undefined;
      try {
        original = await fs.readFile(target.absPath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (original !== undefined && !booleanArg(args.overwrite, true)) {
        throw new Error(`File already exists: ${target.relPath}`);
      }
      const content = stringArg(args.content).replace(/\r\n/g, '\n');
      const stats = await commit('write_file', target, original, content, signal);
      return `Wrote ${target.relPath} (${content.split('\n').length} lines, ${Buffer.byteLength(content)} bytes) ${stats}`;
    },
  });

  registry.register({
    name: 'edit_file',
    description: 'Apply exact text edits atomically.',
    effect: 'write',
    parametersSchema: schema({
      path: { type: 'string' }, edits: { type: 'array' }, oldText: { type: 'string' },
      newText: { type: 'string' }, replaceAll: { type: 'boolean' },
    }, ['path']),
    execute: async (args, signal) => {
      const target = await policy.resolvePath(stringArg(args.path), 'write');
      const original = await fs.readFile(target.absPath, 'utf8');
      const eol = original.includes('\r\n') ? '\r\n' : '\n';
      const edits = Array.isArray(args.edits)
        ? args.edits as Record<string, unknown>[]
        : [{ oldText: args.oldText, newText: args.newText, replaceAll: args.replaceAll }];
      let updated = original;
      let replacements = 0;
      for (const edit of edits) {
        const oldText = stringArg(edit.oldText).replace(/\r?\n/g, eol);
        const newText = stringArg(edit.newText).replace(/\r?\n/g, eol);
        const replaceAll = booleanArg(edit.replaceAll);
        if (!oldText) throw new Error('oldText cannot be empty.');
        let count = 0;
        let offset = 0;
        while ((offset = updated.indexOf(oldText, offset)) !== -1) {
          count += 1;
          offset += oldText.length;
        }
        if (count === 0) throw new Error(`Edit failed for ${target.relPath}: oldText was not found.`);
        if (count > 1 && !replaceAll) {
          throw new Error(`Edit ambiguous for ${target.relPath}: found ${count} matches. Set replaceAll to true.`);
        }
        updated = replaceAll ? updated.split(oldText).join(newText) : updated.replace(oldText, () => newText);
        replacements += replaceAll ? count : 1;
      }
      const stats = await commit('edit_file', target, original, updated, signal);
      return `Edited ${target.relPath} (${replacements} replacement${replacements === 1 ? '' : 's'}) ${stats}`;
    },
  });
}
