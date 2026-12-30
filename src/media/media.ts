import fs from 'node:fs/promises';
import type { AssetKind, AssetRef } from 'flux-mind';
import {
  extForImageMime, hasImageHeader, inspectImageBuffer, isLikelyImagePath,
  MAX_IMAGE_BYTES, MAX_IMAGES_PER_TURN, MAX_TURN_IMAGE_BYTES, type ImageMimeType,
} from './image.js';

export type MediaMimeType = ImageMimeType | 'application/pdf' | 'audio/wav' | 'audio/mp3';
export type MediaExt = 'png' | 'jpg' | 'webp' | 'gif' | 'pdf' | 'wav' | 'mp3';
export const MAX_PDF_BYTES = 20 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_TURN = MAX_IMAGES_PER_TURN;
export const MAX_TURN_MEDIA_BYTES = MAX_TURN_IMAGE_BYTES;

export interface MediaInspection {
  kind: AssetKind;
  mimeType: MediaMimeType;
  ext: MediaExt;
  width?: number;
  height?: number;
  pages?: number;
  audioFormat?: 'wav' | 'mp3';
  durationSec?: number;
}

export function attachmentPrompt(assets: readonly AssetRef[]): string {
  return assets.every(asset => asset.kind === 'image') ? 'Inspect the attached image(s).' : 'Inspect the attached file(s).';
}

export function maxBytesForMediaKind(kind: AssetKind): number {
  return kind === 'image' ? MAX_IMAGE_BYTES : kind === 'file' ? MAX_PDF_BYTES : MAX_AUDIO_BYTES;
}

export function extForMediaMime(mimeType?: string): MediaExt | null {
  switch (mimeType) {
    case 'application/pdf': return 'pdf';
    case 'audio/wav': case 'audio/x-wav': case 'audio/wave': return 'wav';
    case 'audio/mpeg': case 'audio/mp3': return 'mp3';
    default: return extForImageMime(mimeType);
  }
}

function wavDuration(bytes: Buffer): number | undefined {
  let rate = 0;
  for (let pos = 12; pos + 8 <= bytes.length;) {
    const chunk = bytes.toString('latin1', pos, pos + 4);
    const size = bytes.readUInt32LE(pos + 4);
    pos += 8;
    if (pos + size > bytes.length) break;
    if (chunk === 'fmt ' && size >= 16) rate = bytes.readUInt32LE(pos + 8);
    if (chunk === 'data' && rate) return size / rate;
    pos += size + (size & 1);
  }
}

function isMp3(bytes: Buffer): boolean {
  if (bytes.toString('latin1', 0, 3) === 'ID3') {
    return bytes.length >= 10 && bytes.subarray(6, 10).every(b => b < 0x80);
  }
  if (bytes.length < 4 || bytes[0] !== 0xff) return false;
  const flags = bytes[1]!, rates = bytes[2]!;
  return (flags & 0xe0) === 0xe0 && ((flags >> 1) & 3) === 1 && ((flags >> 3) & 3) !== 1
    && (rates >> 4) !== 0 && (rates >> 4) !== 0xf && ((rates >> 2) & 3) !== 3;
}

export function inspectMediaBuffer(bytes: Buffer): MediaInspection | null {
  const image = inspectImageBuffer(bytes);
  if (image) return { kind: 'image', ...image };
  if (/^(?:\xef\xbb\xbf)?[\t\n\v\f\r ]*%PDF-\d\.\d/.test(bytes.toString('latin1', 0, 64))) {
    const pages = bytes.length <= 2 * 1024 * 1024
      ? bytes.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g)?.length : undefined;
    return { kind: 'file', mimeType: 'application/pdf', ext: 'pdf', ...(pages ? { pages } : {}) };
  }
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WAVE') {
    const durationSec = wavDuration(bytes);
    return { kind: 'audio', mimeType: 'audio/wav', ext: 'wav', audioFormat: 'wav',
      ...(durationSec !== undefined ? { durationSec } : {}) };
  }
  if (isMp3(bytes)) return { kind: 'audio', mimeType: 'audio/mp3', ext: 'mp3', audioFormat: 'mp3' };
  return null;
}

export async function mediaHeaderKind(file: string): Promise<AssetKind | null> {
  const handle = await fs.open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(64));
    const header = buffer.subarray(0, bytesRead);
    const media = inspectMediaBuffer(header);
    if (media) return media.kind;
    // A JPEG segment may extend beyond the probe.
    if (header[0] === 0xff && await hasImageHeader(file)) return 'image';
    return null;
  } finally {
    await handle.close();
  }
}

export async function hasMediaHeader(file: string): Promise<boolean> {
  return (await mediaHeaderKind(file)) !== null;
}

export function isLikelyMediaPath(filePath: string): boolean {
  return isLikelyImagePath(filePath) || /\.(pdf|wav|mp3)$/i.test(filePath);
}

export function parseDroppedMediaPath(pastedText: string): string | null {
  if (/[\r\n]/.test(pastedText)) return null;
  const candidate = pastedText.trim().replace(/^&\s+/, '').replace(/^(['"])(.*)\1$/, '$2');
  return isLikelyMediaPath(candidate) ? candidate : null;
}
