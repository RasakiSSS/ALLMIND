import { ALLMIND_VERSION } from '../types.js';

export function formatLogoBanner(width: number, useColor: boolean): string {
  const logo = width >= 68
    ? ' \u2584\u2580\u2588 \u2588   \u2588   \u2588\u2580\u2584\u2580\u2588 \u2588 \u2588\u2584 \u2588 \u2588\u2580\u2584\n \u2588\u2580\u2588 \u2588\u2584\u2584 \u2588\u2584\u2584 \u2588 \u2580 \u2588 \u2588 \u2588 \u2580\u2588 \u2588\u2584\u2580'
    : `\u25c6 ALLMIND v${ALLMIND_VERSION}`;
  return useColor ? `\x1b[96;1m${logo}\x1b[0m` : logo;
}

export function formatUserTurn(text: string, referencedFiles: string[], useColor: boolean, attachments: string[] = []): string {
  const prompt = '\u276f ';
  const body = useColor ? `\x1b[1;96m${prompt}${text}\x1b[0m` : `${prompt}${text}`;
  const badges = [...referencedFiles.map(file => '@' + file), ...attachments.map(label => '📎 ' + label)];
  const files = badges.length
    ? `\n${useColor ? '\x1b[2m' : ''}${badges.join(' ')}${useColor ? '\x1b[0m' : ''}`
    : '';
  const rule = '\u2500'.repeat(56);
  return `\n${useColor ? `\x1b[2m${rule}\x1b[0m` : rule}\n${body}${files}`;
}

function paint(value: string, code: string, enabled: boolean): string {
  return enabled ? `\x1b[${code}m${value}\x1b[0m` : value;
}

function inline(value: string, useColor: boolean): string {
  if (!useColor) return value.replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');
  return value.replace(/\*\*(.+?)\*\*/g, '\x1b[1m$1\x1b[22m').replace(/`([^`]+)`/g, '\x1b[96m$1\x1b[39m');
}

export function renderMarkdown(text: string, useColor: boolean): string {
  const output: string[] = [];
  let fence: string | undefined;
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const marker = /^\s*```\s*([\w.+-]*)\s*$/.exec(line);
    if (marker) {
      if (fence === undefined) {
        fence = marker[1] || 'code';
        output.push(paint(`\u250c\u2500 ${fence}`, '2', useColor));
      } else {
        fence = undefined;
        output.push(paint('\u2514\u2500', '2', useColor));
      }
      continue;
    }
    if (fence !== undefined) {
      output.push(paint(`\u2502 ${line}`, '2;36', useColor));
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) output.push(paint(inline(heading[2]!, useColor), '1;96', useColor));
    else if (/^>\s?/.test(line)) output.push(`${paint('\u259a ', '2', useColor)}${inline(line.replace(/^>\s?/, ''), useColor)}`);
    else if (/^[-*]\s+/.test(line)) output.push(`\u2022 ${inline(line.replace(/^[-*]\s+/, ''), useColor)}`);
    else output.push(inline(line, useColor));
  }
  if (fence !== undefined) output.push(paint('\u2514\u2500', '2', useColor));
  return output.join('\n');
}
