import fs from 'node:fs/promises';

export type ImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGES_PER_TURN = 8;
export const MAX_TURN_IMAGE_BYTES = 24 * 1024 * 1024;

export interface ImageInspection {
  mimeType: ImageMimeType;
  ext: 'png' | 'jpg' | 'webp' | 'gif';
  width?: number;
  height?: number;
}

export function extForImageMime(mimeType?: string): ImageInspection['ext'] | null {
  switch (mimeType) {
    case 'image/png': return 'png';
    case 'image/jpeg': return 'jpg';
    case 'image/webp': return 'webp';
    case 'image/gif': return 'gif';
    default: return null;
  }
}

const png = Buffer.from('89504e470d0a1a0a', 'hex');
const jpeg = Buffer.from('ffd8ff', 'hex');

export function inspectImageBuffer(bytes: Buffer): ImageInspection | null {
  const n = bytes.length;
  if (bytes.subarray(0, 8).equals(png)) {
    if (n < 24 || bytes.toString('latin1', 12, 16) !== 'IHDR') return null;
    return { mimeType: 'image/png', ext: 'png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  const gif = bytes.toString('latin1', 0, 6);
  if (n >= 10 && (gif === 'GIF87a' || gif === 'GIF89a')) {
    return { mimeType: 'image/gif', ext: 'gif', width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  }
  if (n >= 6 && bytes.subarray(0, 3).equals(jpeg)) {
    for (let i = 2; i < n && bytes[i] === 0xff;) {
      while (bytes[i] === 0xff) i++;
      const marker = bytes[i++];
      if (marker === 0xda || marker === 0xd9) break;
      if (!marker || i + 2 > n) return null;
      if (marker >= 0xd0 && marker <= 0xd8) continue;
      const length = bytes.readUInt16BE(i);
      if (length < 2) return null;
      if (marker >= 0xc0 && marker <= 0xc2) {
        if (length < 7 || i + 7 > n) return null;
        return { mimeType: 'image/jpeg', ext: 'jpg', height: bytes.readUInt16BE(i + 3), width: bytes.readUInt16BE(i + 5) };
      }
      if (i + length > n) return null;
      i += length;
    }
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    const webp = { mimeType: 'image/webp', ext: 'webp' } as const;
    switch (bytes.toString('latin1', 12, 16)) {
      case 'VP8 ':
        if (n < 30) return null;
        return { ...webp, width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
      case 'VP8L': {
        if (n < 25 || bytes[20] !== 0x2f) return null;
        const bits = bytes.readUInt32LE(21);
        return { ...webp, width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
      }
      case 'VP8X':
        if (n < 30) return null;
        return { ...webp, width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
    }
  }
  return null;
}

export async function hasImageHeader(file: string): Promise<boolean> {
  const handle = await fs.open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(32));
    // A JPEG prefix can end in the middle of a segment before the frame header.
    return buffer.subarray(0, 3).equals(jpeg) || !!inspectImageBuffer(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

export function isLikelyImagePath(filePath: string): boolean {
  return /\.(png|jpe?g|webp|gif)$/i.test(filePath);
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function parseDroppedImagePath(pastedText: string): string | null {
  if (/[\r\n]/.test(pastedText)) return null;
  const candidate = pastedText.trim().replace(/^&\s+/, '').replace(/^(['"])(.*)\1$/, '$2');
  return isLikelyImagePath(candidate) ? candidate : null;
}
