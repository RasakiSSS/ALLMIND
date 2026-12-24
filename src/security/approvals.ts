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
