import { createFluxServer } from 'flux-mind';
import type { FluxServerHandle, LLMProtocol, ReasoningEffort } from 'flux-mind';
import type { AllmindSession } from '../agent.js';
import { normalizePermissionMode } from '../types.js';
import { SLASH_COMMANDS } from './completer.js';
import { formatDiffCard, paint, plain } from './diff-view.js';
import type { TerminalRenderer } from './terminal.js';

export const providerUsage = '/provider set <name> <protocol> <model> <baseUrl> [apiKeyEnv]';

export function parseProtocol(value: string): LLMProtocol {
  const valid: LLMProtocol[] = ['openai-chat', 'openai-responses', 'anthropic', 'gemini'];
  const protocol = valid.find(item => item === value);
  if (!protocol) throw new Error('Expected protocol ' + valid.join(' | '));
  return protocol;
}

export function parseEffort(value: string): ReasoningEffort {
  const valid: ReasoningEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
  const effort = valid.find(item => item === value);
  if (!effort) throw new Error('Expected effort ' + valid.join(' | '));
  return effort;
}

export function parsePort(value = '4399'): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid studio port');
  return port;
}

export function commandHelp(): string {
  return [
    ...SLASH_COMMANDS.map(item => item.usage.padEnd(45) + item.description),
    providerUsage,
    '/quit is an alias for /exit.',
  ].join('\n');
}

export class Studio {
  private server?: FluxServerHandle;

  async start(session: AllmindSession, port = 4399): Promise<number> {
    if (!this.server) {
      const server = createFluxServer({ port });
      await server.start();
      this.server = server;
      this.attach(session);
    }
    return this.server.getPort();
  }

  attach(session: AllmindSession): void {
    this.server?.attachEngine(session.engine, { mode: 'live' });
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    await server?.close();
  }
}

export interface CommandContext {
  session: AllmindSession;
  renderer: TerminalRenderer;
  studio: Studio;
  exit: () => void;
}

export function warnMissingKey({ session, renderer }: CommandContext): boolean {
  const config = session.getActiveConfig();
  if (config.hasApiKey) return false;
  const key = config.apiKeyEnv ?? 'LLM_API_KEY';
  const message = `⚠ Missing API key for ${config.providerName}. Set ${key} in the environment or .env and restart, or use /provider to switch.`;
  renderer.status(paint(plain(message), 33, renderer.useColor));
  return true;
}

export async function handleSlashCommand(text: string, ctx: CommandContext): Promise<boolean> {
  if (!text.startsWith('/')) return false;
  const { session, renderer, studio } = ctx;
  const [command, ...args] = text.trim().split(/\s+/);
  const value = args.join(' ');
  const show = (message: string) => renderer.status(plain(message));
  const active = () => session.getActiveConfig();
  const model = () => {
    const config = active();
    show(`${config.providerName} / ${config.model} (${config.protocol} · effort:${config.reasoningEffort ?? 'default'})`);
  };
  try {
    switch (command) {
      case '/help':
        show(commandHelp());
        break;
      case '/workspace': {
        const info = await session.workspace.inspect();
        show([
          info.workspaceRoot,
          `Git: ${info.gitBranch ?? 'none'} · ${info.gitDirtyCount} dirty`,
          `Instructions: ${info.instructionFiles.join(', ') || 'none'}`,
        ].join('\n'));
        break;
      }
      case '/sessions':
        show(session.listSessions().map(item =>
          `${item.id}  ${item.title} · ${item.provider}/${item.model} · ${item.turnCount} turns`
        ).join('\n') || 'No saved sessions.');
        break;
      case '/resume':
      case '/new': {
        if (!session.engine.isQuiescent()) throw new Error('Use /stop before switching sessions.');
        if (command === '/new') session.reset();
        else if (!session.resumeSession(value || true)) throw new Error('Session not found.');
        renderer.reset();
        studio.attach(session);
        const record = session.getSessionRecord();
        show(`Session ${record.id} · ${record.title} · ${record.mode}`);
        model();
        warnMissingKey(ctx);
        break;
      }
      case '/rename':
        if (!value) throw new Error('Usage: /rename <title>');
        show('Renamed to ' + session.renameSession(value).title);
        break;
      case '/provider': {
        if (!value) {
          const profiles = Object.values(session.configStore.load().providers);
          show(profiles.map(profile =>
            `${profile.name === active().providerName ? '●' : ' '} ${profile.name} · ${profile.protocol} · ${profile.defaultModel} · ${profile.apiKeyEnv ?? 'profile key'}`
          ).join('\n') + '\n' + providerUsage);
          break;
        }
        if (args[0] === 'set') {
          const [, name, protocol, defaultModel, baseUrl, apiKeyEnv] = args;
          if (!name || !protocol || !defaultModel || !baseUrl || args.length > 6) {
            throw new Error(providerUsage);
          }
          const url = new URL(baseUrl);
          if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Expected an HTTP(S) URL');
          session.upsertProvider({
            name,
            protocol: parseProtocol(protocol),
            defaultModel,
            baseUrl,
            ...(apiKeyEnv ? { apiKeyEnv } : {}),
          });
          session.setProvider(name);
        } else {
          session.setProvider(value);
        }
        model();
        warnMissingKey(ctx);
        break;
      }
      case '/model':
        if (value) session.setModel(value);
        model();
        break;
      case '/effort':
        if (value) session.setReasoningEffort(parseEffort(value));
        model();
        break;
      case '/mode':
        if (value) session.setMode(normalizePermissionMode(value));
        show('Mode: ' + session.policy.getMode());
        break;
      case '/undo':
        show((await session.undo()).message);
        break;
      case '/diff': {
        const diffs = session.getRecentDiffs();
        if (!diffs.length) show('No recent changes.');
        for (const diff of diffs) renderer.status(formatDiffCard(diff, renderer.useColor));
        break;
      }
      case '/board':
        show(JSON.stringify(session.engine.exportBlackboard().entries, null, 2));
        break;
      case '/status':
        model();
        show(`Session ${session.getSessionRecord().id} · ${session.policy.getMode()}`);
        show(JSON.stringify(session.engine.getStatus(), null, 2));
        break;
      case '/studio':
        show(`Studio: http://127.0.0.1:${await studio.start(session, parsePort(args[0]))}`);
        break;
      case '/verbose':
        show('Verbose: ' + (renderer.toggleVerbose() ? 'on' : 'off'));
        break;
      case '/stop':
        session.stop('user');
        show('Stopped current task.');
        break;
      case '/exit':
      case '/quit':
        ctx.exit();
        break;
      default:
        show('Unknown command. Use /help to list commands.');
    }
  } catch (error) {
    show(error instanceof Error ? error.message : String(error));
  }
  return true;
}
