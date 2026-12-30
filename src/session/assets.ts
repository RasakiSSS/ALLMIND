import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AssetKind, AssetRef, ContentPart } from 'flux-mind';
import { resolveHomeDir } from '../config/store.js';
import {
  extForMediaMime, inspectMediaBuffer, maxBytesForMediaKind, MAX_AUDIO_BYTES, MAX_PDF_BYTES, type MediaInspection,
} from '../media/media.js';
import { workspaceBucketId } from '../workspace/context.js';

export interface StoredAssetInfo extends Omit<MediaInspection, 'kind' | 'mimeType'> {
  asset: AssetRef;
}

const prefixes = { image: 'img_', file: 'doc_', audio: 'aud_' };

export function isMediaAssetId(id: string): boolean {
  return typeof id === 'string' && /^(?:img|doc|aud)_[a-f0-9]{12}$/.test(id);
}

export function matchesAssetKind(id: string, kind: AssetKind): boolean {
  return isMediaAssetId(id) && id.startsWith(prefixes[kind]);
}

export function mediaAssetId(kind: AssetKind, bytes: Buffer): string {
  return prefixes[kind] + createHash('sha256').update(bytes).digest('hex').slice(0, 12);
}

export function isImageAssetId(id: string): boolean {
  return matchesAssetKind(id, 'image');
}

export function imageAssetId(bytes: Buffer): string {
  return mediaAssetId('image', bytes);
}

function checkSize(size: number, kind?: AssetKind): void {
  if (!size) throw new Error('Cannot attach an empty file.');
  if (size <= (kind ? maxBytesForMediaKind(kind) : Math.max(MAX_PDF_BYTES, MAX_AUDIO_BYTES))) return;
  if (kind === 'image') throw new Error('Image exceeds the 10 MB per-image limit.');
  throw new Error('Attachment exceeds the 20 MB per-file limit.');
}

export class AssetStore {
  private readonly registered = new Map<string, StoredAssetInfo>();
  private readonly assetsDir: string;

  constructor(options: { homeDir?: string; workspaceRoot: string }) {
    this.assetsDir = path.join(resolveHomeDir(options.homeDir), 'sessions', workspaceBucketId(options.workspaceRoot), 'assets');
  }

  async ingestBuffer(bytes: Buffer, opts?: { label?: string }): Promise<StoredAssetInfo> {
    return this.store(bytes, opts?.label);
  }

  private async store(bytes: Buffer, label?: string, archiveId?: string): Promise<StoredAssetInfo> {
    const inspected = inspectMediaBuffer(bytes);
    if (!inspected) {
      checkSize(bytes.length);
      throw new Error('Invalid or unsupported attachment. Expected PNG, JPEG, WebP, GIF (10 MB), PDF, WAV or MP3 (20 MB).');
    }
    const { kind, mimeType, ...metadata } = inspected;
    checkSize(bytes.length, kind);
    const id = archiveId && matchesAssetKind(archiveId, kind) ? archiveId : mediaAssetId(kind, bytes);
    const file = path.join(this.assetsDir, `${id}.${metadata.ext}`);
    await fs.mkdir(this.assetsDir, { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (archiveId && !(await fs.readFile(file)).equals(bytes)) throw new Error(`Conflicting archive asset: ${id}`);
    }
    const info: StoredAssetInfo = { ...metadata, asset: { id, kind, mimeType, label, byteLength: bytes.length } };
    this.registered.set(id, info);
    return structuredClone(info);
  }

  async ingestFile(absPath: string, label?: string): Promise<StoredAssetInfo> {
    const stat = await fs.stat(absPath);
    if (!stat.isFile()) throw new Error(`Not a regular file: ${absPath}`);
    checkSize(stat.size);
    return this.ingestBuffer(await fs.readFile(absPath), { label: label ?? path.basename(absPath) });
  }

  // Commit a validated batch without losing dimensions or exposing rejected attachments.
  adopt(pending: AssetStore): void {
    if (pending.assetsDir !== this.assetsDir) throw new Error('Attachment batch belongs to another workspace.');
    for (const [id, info] of pending.registered) {
      if (!this.registered.has(id)) this.registered.set(id, structuredClone(info));
    }
  }

  registerExisting(assets?: readonly AssetRef[]): void {
    for (const asset of assets ?? []) {
      if (!asset || !matchesAssetKind(asset.id, asset.kind)) continue;
      const ext = extForMediaMime(asset.mimeType);
      if (ext && !this.registered.has(asset.id)) this.registered.set(asset.id, { asset: structuredClone(asset), ext });
    }
  }

  getSessionAsset(assetId: string): StoredAssetInfo | undefined {
    return structuredClone(this.registered.get(assetId));
  }

  listSessionAssets(): AssetRef[] {
    return Array.from(this.registered.values(), info => structuredClone(info.asset));
  }

  toAssetRefPart(asset: AssetRef): ContentPart {
    return { type: 'asset_ref', asset: structuredClone(asset) };
  }

  async readAssetBytes(assetId: string): Promise<{ bytes: Buffer; info: StoredAssetInfo } | null> {
    const info = this.getSessionAsset(assetId);
    if (!info || !isMediaAssetId(assetId)) return null;
    const file = path.join(this.assetsDir, `${assetId}.${info.ext}`);
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > maxBytesForMediaKind(info.asset.kind)) return null;
      const bytes = await fs.readFile(file);
      const inspected = inspectMediaBuffer(bytes);
      if (!inspected || inspected.ext !== info.ext || inspected.kind !== info.asset.kind ||
          bytes.length > maxBytesForMediaKind(inspected.kind)) return null;
      const { kind, mimeType, ...metadata } = inspected;
      return { bytes, info: { ...metadata, asset: { ...info.asset, kind, mimeType, byteLength: bytes.length } } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async resolveContentPart(asset: AssetRef): Promise<ContentPart | null> {
    const found = await this.readAssetBytes(asset.id);
    if (!found?.info.asset.mimeType || found.info.asset.kind !== asset.kind) return null;
    const { ext, asset: { mimeType } } = found.info;
    const data = found.bytes.toString('base64');
    const label = asset.label ? { label: asset.label } : {};
    if (asset.kind === 'file') {
      return { type: 'input_file', input_file: { data, mimeType, filename: asset.label ?? `${asset.id}.${ext}` }, ...label };
    }
    if (asset.kind === 'audio') {
      return { type: 'input_audio', input_audio: { data, format: ext === 'mp3' ? 'mp3' : 'wav' }, ...label };
    }
    return {
      type: 'image_url',
      image_url: { url: `data:${mimeType};base64,${data}`, detail: 'auto' },
      mimeType, ...label,
    };
  }

  async restoreArchiveAsset(asset: AssetRef, bytes: Buffer): Promise<StoredAssetInfo> {
    return this.store(bytes, asset.label, asset.id);
  }
}
