import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AssetRef, ContentPart } from 'flux-mind';
import { resolveHomeDir } from '../config/store.js';
import { extForImageMime, inspectImageBuffer, MAX_IMAGE_BYTES, type ImageInspection } from '../media/image.js';
import { workspaceBucketId } from '../workspace/context.js';

export interface StoredAssetInfo {
  asset: AssetRef;
  ext: ImageInspection['ext'];
  width?: number;
  height?: number;
}

export function isImageAssetId(id: string): boolean {
  return typeof id === 'string' && /^img_[a-f0-9]{12}$/.test(id);
}

export function imageAssetId(bytes: Buffer): string {
  return 'img_' + createHash('sha256').update(bytes).digest('hex').slice(0, 12);
}

function checkSize(size: number): void {
  if (!size) throw new Error('Cannot attach an empty image.');
  if (size > MAX_IMAGE_BYTES) throw new Error('Image exceeds the 10 MB per-image limit.');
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
    checkSize(bytes.length);
    const inspected = inspectImageBuffer(bytes);
    if (!inspected) throw new Error('Invalid or unsupported image. Expected PNG, JPEG, WebP, or GIF.');
    const { mimeType, ...metadata } = inspected;
    const id = archiveId && isImageAssetId(archiveId) ? archiveId : imageAssetId(bytes);
    const file = path.join(this.assetsDir, `${id}.${metadata.ext}`);
    await fs.mkdir(this.assetsDir, { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (archiveId && !(await fs.readFile(file)).equals(bytes)) throw new Error(`Conflicting archive asset: ${id}`);
    }
    const info: StoredAssetInfo = { ...metadata, asset: { id, kind: 'image', mimeType, label, byteLength: bytes.length } };
    this.registered.set(id, info);
    return structuredClone(info);
  }

  async ingestFile(absPath: string, label?: string): Promise<StoredAssetInfo> {
    const stat = await fs.stat(absPath);
    if (!stat.isFile()) throw new Error(`Not a regular file: ${absPath}`);
    checkSize(stat.size);
    return this.ingestBuffer(await fs.readFile(absPath), { label: label ?? path.basename(absPath) });
  }

  // Commit a validated batch without losing dimensions or exposing rejected images.
  adopt(pending: AssetStore): void {
    if (pending.assetsDir !== this.assetsDir) throw new Error('Image batch belongs to another workspace.');
    for (const [id, info] of pending.registered) {
      if (!this.registered.has(id)) this.registered.set(id, structuredClone(info));
    }
  }

  registerExisting(assets?: readonly AssetRef[]): void {
    for (const asset of assets ?? []) {
      if (asset?.kind !== 'image' || !isImageAssetId(asset.id)) continue;
      const ext = extForImageMime(asset.mimeType);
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
    if (!info || !isImageAssetId(assetId)) return null;
    const file = path.join(this.assetsDir, `${assetId}.${info.ext}`);
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) return null;
      const bytes = await fs.readFile(file);
      const inspected = inspectImageBuffer(bytes);
      if (!inspected || inspected.ext !== info.ext || bytes.length > MAX_IMAGE_BYTES) return null;
      info.width = inspected.width;
      info.height = inspected.height;
      return { bytes, info };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async resolveContentPart(asset: AssetRef): Promise<ContentPart | null> {
    const found = await this.readAssetBytes(asset.id);
    if (!found) return null;
    const mimeType = found.info.asset.mimeType;
    return {
      type: 'image_url',
      image_url: { url: `data:${mimeType};base64,${found.bytes.toString('base64')}`, detail: 'auto' },
      mimeType, ...(asset.label ? { label: asset.label } : {}),
    };
  }

  async restoreArchiveAsset(asset: AssetRef, bytes: Buffer): Promise<StoredAssetInfo> {
    return this.store(bytes, asset.label, asset.id);
  }
}
