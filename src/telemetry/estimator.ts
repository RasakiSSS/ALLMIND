import type { ChatMessage, ToolDescriptor } from 'flux-mind';

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let total = 0;
  let other = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (/\s/u.test(char)) continue;
    if (code >= 0x2e80 || (code >= 0xff01 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)) {
      total += 1.5;
    } else {
      other++;
    }
  }
  total += other / 3.8;
  return Math.max(1, Math.ceil(total));
}

function withoutBase64(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutBase64);
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (/^(data|base64)$/i.test(key) && typeof item === 'string') continue;
      result[key] = withoutBase64(item);
    }
    return result;
  }
  if (typeof value === 'string' && /^data:[^,]*;base64,/i.test(value)) return '[image]';
  return value;
}

export function estimateMessagesTokens(
  messages: readonly ChatMessage[],
  tools: readonly ToolDescriptor[],
  instructions?: string,
): number {
  let total = instructions ? estimateTextTokens(instructions) : 0;
  for (const message of messages) {
    if (message.role === 'user' && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === 'image_url' || (part.type === 'asset_ref' && part.asset.kind === 'image')) total += 1_000;
        else if (part.type === 'input_audio' || (part.type === 'asset_ref' && part.asset.kind === 'audio')) total += 500;
        else if (part.type === 'input_file' || (part.type === 'asset_ref' && part.asset.kind === 'file')) {
          const byteLength = part.type === 'input_file' ? Buffer.byteLength(part.input_file.data, 'base64') : part.asset.byteLength;
          total += Math.min(50_000, Math.max(1_500, Math.ceil((byteLength ?? 0) / 80)));
        } else total += estimateTextTokens(JSON.stringify(withoutBase64(part)));
      }
      total += estimateTextTokens(message.role);
    } else {
      total += estimateTextTokens(JSON.stringify(withoutBase64(message)));
    }
  }
  if (tools.length) total += estimateTextTokens(JSON.stringify(tools));
  return total;
}
