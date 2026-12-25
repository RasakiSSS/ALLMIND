import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from '../config/store.js';
import type { ApprovalDecision, ApprovalHandler, ApprovalRequest } from '../types.js';
import { workspaceBucketId } from '../workspace/context.js';

// Only unquoted literal tokens can bypass a prompt. Shell syntax requires a fresh decision.
function literalTokens(command: string): string[] | null {
  if (!/^[a-zA-Z0-9_./:@=+ -]+$/.test(command) || !command.trim()) return null;
  return command.trim().split(/ +/);
}

export function isSafeReadOnlyShellCommand(command: string): boolean {
  const tokens = literalTokens(command);
  if (!tokens) return false;
  const [program, subcommand, ...args] = tokens;
  if (/^(ls|dir|pwd|get-childitem|get-location)$/i.test(program!)) {
    return tokens.slice(1).every(arg => !arg.startsWith('-')
      || /^(-[alhR]+|-Force|-Name|-Recurse|-File|-Directory|-Path|-LiteralPath|--all|--long)$/i.test(arg));
  }
  if (program === 'node' || program === 'npm') {
    return tokens.length === 2 && (subcommand === '-v' || subcommand === '--version');
  }
  if (program === 'tsc') {
    return subcommand === '--noEmit' && (args.length === 0 || args.join(' ') === '--pretty false');
  }
  if (program !== 'git') return false;
  switch (subcommand) {
    case 'branch':
      return args.every(arg => /^(--show-current|--list|--all|--remotes|-[arv]+)$/.test(arg));
    case 'status':
      return args.every(arg => !arg.startsWith('-')
        || /^(--short|--branch|--porcelain(=v[12])?|--ignored|-[sbu]+)$/.test(arg));
    case 'log':
    case 'diff':
    case 'show':
      return args.every(arg => !arg.startsWith('-')
        || /^(--|--stat|--staged|--cached|--oneline|--name-only|--name-status|--graph|--all|--decorate|--check|--shortstat|--no-color|--max-count=\d+|-[np]?\d*|-U\d+)$/.test(arg));
    default:
      return false;
  }
}

export function isHighRiskOrOutsideShellCommand(command: string, workspaceRoot?: string): boolean {
  if (/(?:^|[\s"'=:/\\])\.\.(?:[\\/]|$|[\s"'])/.test(command)) return true;
  if (/(?:^|[\s"'=])~[\\/]/.test(command)) return true;
  if (workspaceRoot) {
    const normalizeDrive = (value: string): string => process.platform === 'win32'
      ? value.replace(/^([a-z]):/i, (_match, drive: string) => `${drive.toUpperCase()}:`)
      : value;
    const normRoot = normalizeDrive(path.resolve(workspaceRoot));
    const isOutside = (candidate: string): boolean => {
      const normTarget = normalizeDrive(path.resolve(candidate));
      const rel = path.relative(normRoot, normTarget);
      return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    };
    for (const match of command.matchAll(/[a-zA-Z]:[\\/][^\s"'`|;&<>()]*/g)) {
      if (isOutside(match[0])) return true;
    }
    for (const match of command.matchAll(/(?:^|[\s"'=])(\/(?:etc|var|usr|home|root|tmp|opt|mnt|Volumes|Users)(?:\/[^\s"'`|;&<>()]*)?)/g)) {
      if (match[1] && isOutside(match[1])) return true;
    }
  }
  if (/\b(?:rm|del|erase|rmdir|rd|remove-item|ri|shred)\b/i.test(command)) return true;
  if (/\bgit\s+(?:push|reset\s+--hard|clean\b|checkout\s+--|restore\s+(?:--staged\s+)?\.|branch\s+-D|rebase\b)/i.test(command)) return true;
  if (/\b(?:curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm|ssh|scp|sftp|nc|netcat|telnet)\b/i.test(command)) return true;
  if (/\b(?:npm|pnpm|yarn|pip|pip3|cargo|dotnet)\s+(?:install|i|add|uninstall|remove|publish|link)\b/i.test(command)) return true;
  if (/\b(?:sudo|su|runas|reg|regedit|sc|netsh|schtasks|shutdown|reboot|taskkill|stop-process|kill|killall|pkill|chmod|chown|icacls|set-executionpolicy)\b/i.test(command)) return true;
  if (/-Verb\s+RunAs\b/i.test(command)) return true;
  return false;
}

export function extractCommandPrefix(command: string): string {
  const tokens = command.trim().split(/\s+/);
  const length = tokens[0] === 'npm' && tokens[1] === 'run' ? 3
    : ['git', 'npm', 'pnpm', 'yarn'].includes(tokens[0]!) ? 2 : 1;
  return tokens.slice(0, length).join(' ');
}

export class ApprovalBroker {
  private readonly file: string;
  private readonly prefixes = new Set<string>();
  private handler?: ApprovalHandler;

  constructor(options: { workspaceRoot: string; homeDir?: string; handler?: ApprovalHandler }) {
    this.handler = options.handler;
    const bucket = workspaceBucketId(options.workspaceRoot);
    this.file = path.join(resolveHomeDir(options.homeDir), 'approvals', bucket + '.json');
    if (fs.existsSync(this.file)) {
      const saved: string[] = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const prefix of saved) this.prefixes.add(prefix);
    }
  }

  setHandler(handler: ApprovalHandler | undefined): void {
    this.handler = handler;
  }

  isPrefixAllowed(command: string): boolean {
    const tokens = literalTokens(command);
    if (!tokens) return false;
    const normalized = tokens.join(' ');
    for (const prefix of this.prefixes) {
      if (normalized === prefix || normalized.startsWith(prefix + ' ')) return true;
    }
    return false;
  }

  addAllowedPrefix(prefix: string): void {
    const tokens = literalTokens(prefix);
    if (!tokens) return;
    this.prefixes.add(tokens.join(' '));
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file, JSON.stringify([...this.prefixes], null, 2) + '\n', { mode: 0o600 });
  }

  async requestApproval(
    request: Omit<ApprovalRequest, 'id'>,
    signal?: AbortSignal,
  ): Promise<ApprovalDecision> {
    signal?.throwIfAborted();
    if (!this.handler) return 'deny';
    const decision = await this.handler({ ...request, id: randomUUID() }, signal);
    signal?.throwIfAborted();
    if (decision === 'allow_prefix' && request.prefix) this.addAllowedPrefix(request.prefix);
    return decision;
  }
}
