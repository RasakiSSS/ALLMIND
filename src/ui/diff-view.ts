import { stripVTControlCharacters } from 'node:util';
import type { FileEditDiffRecord } from '../types.js';

export function plain(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

export function paint(text: string, code: number, enabled = true): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export function formatDiffCard(record: FileEditDiffRecord, useColor = true): string {
  const { relPath, added, removed, diffText } = record;
  const header = paint(`✎ ${plain(relPath)} (+${added} / -${removed})`, 1, useColor);
  const lines = diffText.split('\n', 61);
  if (lines.at(-1) === '') lines.pop();
  const output = [header];
  for (const [index, raw] of lines.slice(0, 60).entries()) {
    const line = plain(raw);
    if (index < 2 && /^(---|\+\+\+) /.test(line)) output.push(paint(line, 2, useColor));
    else if (line.startsWith('@@')) output.push(paint(line, 36, useColor));
    else if (line.startsWith('+')) output.push(paint(line, 32, useColor));
    else if (line.startsWith('-')) output.push(paint(line, 31, useColor));
    else output.push(line);
  }
  if (lines.length > 60) output.push(paint('… diff truncated after 60 lines', 2, useColor));
  return output.join('\n');
}

export function formatToolDispatch(toolName: string, args: Record<string, unknown>, useColor = true): string {
  const path = String(args.path ?? '.');
  let summary: string;
  switch (toolName) {
    case 'view_asset':
      summary = 'View asset ' + String(args.assetId ?? '');
      break;
    case 'read_file':
      summary = `Read ${path}`;
      if (args.startLine || args.endLine) summary += ` (lines ${args.startLine ?? 1}–${args.endLine ?? 'end'})`;
      break;
    case 'list_dir':
      summary = `List ${path}`;
      break;
    case 'search_files':
      summary = `Search "${args.pattern}" in ${path}`;
      break;
    case 'write_file':
      summary = `Write ${path}`;
      break;
    case 'edit_file':
      summary = `Edit ${path}`;
      break;
    case 'run_shell':
      summary = `Run ${args.command}`;
      break;
    default:
      summary = toolName;
  }
  const compact = plain(summary).replace(/\s+/g, ' ');
  return paint('  ├─ ' + (compact.length > 180 ? compact.slice(0, 179) + '…' : compact), 2, useColor);
}

export function formatToolDone(toolName: string, ok: boolean, durationMs: number, useColor = true, dedupMode?: string): string {
  const suffix = dedupMode === 'cache_hit'
    ? ' (cached)'
    : dedupMode === 'in_flight_coalesced'
      ? ' (coalesced)'
      : '';
  const label = `  └─ ${ok ? '✓' : '✗'} ${plain(toolName)} ${Math.round(durationMs)}ms${suffix}`;
  return paint(label, ok ? 32 : 31, useColor);
}
