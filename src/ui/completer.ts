export interface SlashCommandSpec {
  name: string;
  usage: string;
  description: string;
}

export const SLASH_COMMANDS: readonly SlashCommandSpec[] = [
  {
    name: '/help',
    usage: '/help',
    description: 'Show commands and shortcuts',
  },
  {
    name: '/attach',
    usage: '/attach [path|clear|rm <n>]',
    description: 'Attach, list, or clear image, PDF, or audio files',
  },
  {
    name: '/paste',
    usage: '/paste',
    description: 'Attach an image or media file from the clipboard (Alt+V)',
  },
  {
    name: '/workspace',
    usage: '/workspace',
    description: 'Show Git and instruction files',
  },
  {
    name: '/sessions',
    usage: '/sessions',
    description: 'List recent sessions',
  },
  {
    name: '/resume',
    usage: '/resume [id]',
    description: 'Resume by ID, unique prefix or latest',
  },
  {
    name: '/config',
    usage: '/config [reload|open|path]',
    description: 'Open or hot-reload ~/.allmind/config.toml',
  },
  { name: '/stats', usage: '/stats [live]', description: 'Show or toggle live LLM telemetry card' },
  { name: '/inspect', usage: '/inspect [topo|node|board|stats]', description: 'Open or print Flux Inspector (Ctrl+G)' },
  { name: '/export', usage: '/export [path]', description: 'Export session as node-split .zip archive' },
  { name: '/import', usage: '/import <path.zip>', description: 'Import an ALLMIND or Flux Studio .zip session' },
  { name: '/context', usage: '/context [tokens]', description: 'Show or set context compaction waterline' },
  {
    name: '/rename',
    usage: '/rename <title>',
    description: 'Rename this session',
  },
  {
    name: '/provider',
    usage: '/provider [name|set ...]',
    description: 'List, select or configure providers',
  },
  {
    name: '/model',
    usage: '/model [name|list|refresh]',
    description: 'Show, pick, or change model',
  },
  {
    name: '/models',
    usage: '/models [refresh]',
    description: 'List or refresh available models',
  },
  {
    name: '/effort',
    usage: '/effort [off|low|medium|high|xhigh|max|<custom>]',
    description: 'Set reasoning effort (default: off)',
  },
  {
    name: '/depth',
    usage: '/depth [unlimited|quick|standard|deep|long|<n>]',
    description: 'Set per-turn energy depth budget',
  },
  {
    name: '/kill',
    usage: '/kill <thoughtId> [reason]',
    description: 'Terminate a single thought or tool relay',
  },
  {
    name: '/permissions',
    usage: '/permissions [read-only|ask|workspace-write|full-access]',
    description: 'Show or change permission mode',
  },
  {
    name: '/mode',
    usage: '/mode [read-only|ask|workspace-write|full-access]',
    description: 'Alias for /permissions',
  },
  {
    name: '/undo',
    usage: '/undo',
    description: 'Undo the last file change',
  },
  {
    name: '/diff',
    usage: '/diff',
    description: 'Review recent file changes',
  },
  {
    name: '/board',
    usage: '/board',
    description: 'Inspect the blackboard',
  },
  {
    name: '/status',
    usage: '/status',
    description: 'Show engine and session status',
  },
  {
    name: '/studio',
    usage: '/studio [port]',
    description: 'Start or show Flux Studio',
  },
  {
    name: '/verbose',
    usage: '/verbose',
    description: 'Toggle detailed traces',
  },
  {
    name: '/stop',
    usage: '/stop',
    description: 'Stop the current task',
  },
  {
    name: '/new',
    usage: '/new',
    description: 'Start a new session',
  },
  {
    name: '/exit',
    usage: '/exit',
    description: 'Close ALLMIND',
  },
];

export function completeSlashCommand(input: string): SlashCommandSpec[] {
  if (!input.startsWith('/') || /\s/.test(input)) return [];
  return SLASH_COMMANDS.filter(command => command.name.startsWith(input.toLowerCase()));
}

export function formatFileMention(file: string): string {
  return /[\s'(),;\]@（）【】《》「」『』，、。！？；：“”‘’]|[.:!?]$/.test(file) ? `@"${file}"` : '@' + file;
}

export function extractAtMentionToken(input: string, cursorPos = input.length) {
  const left = input.slice(0, cursorPos);
  const quoted = /(?:^|[^A-Za-z0-9._%+-])@"([^"\n]*)$/.exec(left);
  if (quoted) {
    const query = quoted[1]!;
    const closing = input.indexOf('"', cursorPos);
    return { start: cursorPos - query.length - 2, end: closing < 0 ? cursorPos : closing + 1, query };
  }
  const match = /(?:^|[^A-Za-z0-9._%+-])@([^\s<>"'(),;\]@（）【】《》「」『』，、。！？；：“”‘’]*)$/.exec(left);
  if (!match) return null;
  const query = match[1]!;
  const suffix = /^[^\s<>"'(),;\]@（）【】《》「」『』，、。！？；：“”‘’]*/.exec(input.slice(cursorPos))![0];
  return { start: cursorPos - query.length - 1, end: cursorPos + suffix.length, query };
}

export function applyCompletion(input: string, tokenStart: number, tokenEnd: number, replacement: string): string {
  return input.slice(0, tokenStart) + replacement + input.slice(tokenEnd);
}
