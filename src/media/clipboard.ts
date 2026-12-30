import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { inspectImageBuffer, MAX_IMAGE_BYTES } from './image.js';
import { isLikelyMediaPath } from './media.js';

export type ClipboardReadResult =
  | { kind: 'image'; bytes: Buffer; label: string }
  | { kind: 'files'; paths: string[] }
  | { kind: 'empty'; reason: string };
export type ClipboardReader = () => Promise<ClipboardReadResult>;

const run = promisify(execFile);
const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
if ([System.Windows.Forms.Clipboard]::ContainsImage()) {
  $image = [System.Windows.Forms.Clipboard]::GetImage()
  $ms = [System.IO.MemoryStream]::new()
  try {
    $image.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    'IMAGE:' + [Convert]::ToBase64String($ms.ToArray())
  } finally {
    $ms.Dispose()
    $image.Dispose()
  }
} elseif ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {
  foreach ($file in [System.Windows.Forms.Clipboard]::GetFileDropList()) { 'FILE:' + $file }
}
`;

export async function readClipboardImage(): Promise<ClipboardReadResult> {
  const commands: [string, string[]][] = [];
  if (process.platform === 'win32') {
    commands.push(['powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', script]]);
  } else if (process.platform === 'darwin') {
    commands.push(['pngpaste', ['-']]);
  } else if (process.platform === 'linux') {
    commands.push(['wl-paste', ['--no-newline', '--type', 'image/png']],
      ['xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o']]);
  }
  for (const [command, args] of commands) {
    try {
      const { stdout } = await run(command, args, {
        encoding: 'buffer', timeout: 8000, windowsHide: true, maxBuffer: MAX_IMAGE_BYTES * 2,
      });
      let bytes = stdout;
      if (process.platform === 'win32') {
        const output = stdout.toString('utf8').trim();
        if (!output.startsWith('IMAGE:')) {
          const paths: string[] = [];
          for (const line of output.split(/\r?\n/)) {
            const file = line.slice(5);
            if (line.startsWith('FILE:') && isLikelyMediaPath(file) && (await fs.stat(file).catch(() => null))?.isFile()) {
              paths.push(file);
            }
          }
          if (paths.length) return { kind: 'files', paths };
          continue;
        }
        bytes = Buffer.from(output.slice(6), 'base64');
      }
      if (inspectImageBuffer(bytes)) return { kind: 'image', bytes, label: 'clipboard.png' };
    } catch {
      // The clipboard may be empty, locked, or served by a different display server.
    }
  }
  return { kind: 'empty', reason: 'Clipboard does not contain an image or media file.' };
}
