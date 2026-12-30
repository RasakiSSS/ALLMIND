import { formatByteSize } from '../media/image.js';
import type { StoredAssetInfo } from '../session/assets.js';
import { createFluxServer } from 'flux-mind';
import type { FluxServerHandle, LLMProtocol } from 'flux-mind';
import type { AllmindSession } from '../agent.js';
import { normalizePermissionMode, parseDepthSetting, parseEffortSetting, type EffortLevel, type InspectorTab } from '../types.js';
import { formatCompactTokens } from '../telemetry/format.js';
import { SLASH_COMMANDS } from './completer.js';
import { formatDiffCard, paint, plain } from './diff-view.js';
import { FluxInspectorState, formatDepthShort, renderInspectorDrawer } from './inspector.js';
import type { TerminalRenderer } from './terminal.js';
import { formatTelemetryCard } from '../telemetry/format.js';
import { spawn } from 'node:child_process';

export const providerUsage = '/provider set <name> <protocol> <model> <baseUrl> [apiKeyEnv]';

export function parseProtocol(value: string): LLMProtocol {
  const valid: LLMProtocol[] = ['openai-chat', 'openai-responses', 'anthropic', 'gemini'];
  const protocol = valid.find(item => item === value);
  if (!protocol) throw new Error('Expected protocol ' + valid.join(' | '));
  return protocol;
}

export function parseEffort(value: string): EffortLevel | 'off' {
  const effort = parseEffortSetting(value);
  if (!effort) throw new Error('Expected effort off | low | medium | high | xhigh | max | <custom>');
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
      const server = createFluxServer({ port, traceFilePath: null, quiet: true });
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
  openPicker?: (kind: 'mode' | 'effort' | 'depth' | 'provider' | 'model' | 'resume') => void;
  openInspector?: (tab?: InspectorTab) => void;
  toggleTelemetryDrawer?: () => boolean;
}

function parseInspectorTab(raw?: string): InspectorTab | undefined {
  switch (raw?.trim().toLowerCase()) {
    case '1':
    case 'topo':
    case 'topology':
      return 'topo';
    case '2':
    case 'node':
    case 'nodes':
      return 'node';
    case '3':
    case 'board':
    case 'blackboard':
      return 'board';
    case '4':
    case 'stats':
    case 'telemetry':
    case 'energy':
      return 'stats';
    default:
      return undefined;
  }
}

export function warnMissingKey({ session, renderer }: CommandContext): boolean {
  const config = session.getActiveConfig();
  if (config.hasApiKey) return false;
  const key = config.apiKeyEnv && /^[A-Z_][A-Z0-9_]*$/.test(config.apiKeyEnv)
    ? config.apiKeyEnv
    : 'api_key in config.toml';
  const message = `Missing API key for ${config.providerName}. Set ${key}, or edit ${session.configStore.getConfigPath()} with /config open.`;
  renderer.status(paint(plain(message), 33, renderer.useColor));
  return true;
}

export function attachmentLabel({ asset }: StoredAssetInfo): string {
  return `${asset.label ?? asset.id} (${formatByteSize(asset.byteLength ?? 0)})`;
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
    show(`${config.providerName} / ${config.model} (${config.protocol} · effort:${config.reasoningEffort ?? 'off'})`);
  };
  try {
    switch (command) {
      case '/attach': {
        if (!value) {
          const staged = session.getStagedAssets();
          show(staged.map(({ asset }, i) =>
            `[${i + 1}] ${asset.label ?? asset.id} (${formatByteSize(asset.byteLength ?? 0)}, ${asset.id})`
          ).join('\n') || 'No staged image attachments.');
        } else if (value === 'clear') {
          show(`Cleared ${session.clearStagedAssets()} image attachment(s).`);
        } else if (args[0] === 'rm') {
          const id = args[1];
          const removed = session.removeStagedAsset(id && /^\d+$/.test(id) ? Number(id) : id);
          show(removed ? 'Removed ' + attachmentLabel(removed) : 'No matching staged image attachment.');
        } else {
          const file = text.trim().slice(command.length).trim().replace(/^(['"])(.*)\1$/, '$2');
          show('Attached ' + attachmentLabel(await session.stageImageFile(file)));
        }
        break;
      }
      case '/paste': {
        const { staged, reason } = await session.stageClipboardImage();
        show(staged.length ? 'Attached ' + staged.map(attachmentLabel).join(', ') : reason ?? 'No clipboard image.');
        break;
      }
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
        if (command === '/resume' && !value && ctx.openPicker) { ctx.openPicker('resume'); break; }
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
          if (ctx.openPicker) { ctx.openPicker('provider'); break; }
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
      case '/models': {
        const res = await session.getModelOptions({ forceRemote: value === 'refresh' });
        const header = `Models (${res.source}${res.error ? ' · ' + res.error : ''}):`;
        const lines = res.models.map(item => {
          const mark = item.id === active().model ? '●' : ' ';
          const ctxNote = item.contextWindowTokens ? ` · Ctx ${formatCompactTokens(item.contextWindowTokens)}` : '';
          return `${mark} ${item.id}${ctxNote}`;
        });
        show([header, ...lines].join('\n'));
        break;
      }
      case '/model':
        if (!value && ctx.openPicker) { ctx.openPicker('model'); break; }
        if (value === 'list' || value === 'refresh') {
          const res = await session.getModelOptions({ forceRemote: value === 'refresh' });
          const header = `Models (${res.source}${res.error ? ' · ' + res.error : ''}):`;
          const lines = res.models.map(item => {
            const mark = item.id === active().model ? '●' : ' ';
            const ctxNote = item.contextWindowTokens ? ` · Ctx ${formatCompactTokens(item.contextWindowTokens)}` : '';
            return `${mark} ${item.id}${ctxNote}`;
          });
          show([header, ...lines].join('\n'));
          break;
        }
        if (value) session.setModel(value);
        model();
        break;
      case '/effort':
        if (!value && ctx.openPicker) { ctx.openPicker('effort'); break; }
        if (value) session.setReasoningEffort(parseEffort(value));
        model();
        break;
      case '/depth': {
        if (!value && ctx.openPicker) { ctx.openPicker('depth'); break; }
        if (value) {
          session.setDepth(parseDepthSetting(value)!);
          studio.attach(session);
        }
        show('Depth: ' + formatDepthShort(session.getDepth()));
        break;
      }
      case '/kill': {
        const thoughtId = args[0];
        if (!thoughtId) throw new Error('Usage: /kill <thoughtId> [reason]');
        const reason = args.slice(1).join(' ') || 'cli_kill';
        const outcome = session.killThought(thoughtId, reason);
        if (!outcome.ok) throw new Error(outcome.error ?? `Failed to kill ${thoughtId}`);
        show(`Killed ${thoughtId} (${outcome.status}).`);
        break;
      }
      case '/permissions':
      case '/permission':
      case '/mode':
        if (!value && ctx.openPicker) { ctx.openPicker('mode'); break; }
        if (value) session.setMode(normalizePermissionMode(value));
        show('Permissions: ' + session.policy.getMode());
        break;
      case '/stats':
        if (value === 'live' && ctx.openInspector) ctx.openInspector('stats');
        else if (value === 'live' && ctx.toggleTelemetryDrawer) ctx.toggleTelemetryDrawer();
        else show(formatTelemetryCard(session.getTelemetry(), process.stdout.columns ?? 72, renderer.useColor));
        break;
      case '/inspect': {
        const parsedTab = value ? parseInspectorTab(args[0]) : undefined;
        if (value && !parsedTab) throw new Error('Usage: /inspect [topo|node|board|stats]');
        if (ctx.openInspector) {
          ctx.openInspector(parsedTab);
          break;
        }
        const state = new FluxInspectorState();
        state.openTab(parsedTab ?? 'topo');
        const rendered = renderInspectorDrawer({
          state,
          snapshot: session.getEngineSnapshot(),
          graph: session.getGraphSnapshot(),
          telemetry: session.getTelemetry(),
          depth: session.getDepth(),
          width: Math.max(60, (process.stdout.columns ?? 84) - 2),
          maxRows: 16,
          useColor: renderer.useColor,
        });
        renderer.status(rendered.text);
        break;
      }
      case '/export': {
        const exported = await session.exportSession(value || undefined);
        show(`Exported session (${exported.nodeCount} nodes, ${(exported.byteLength / 1024).toFixed(1)} KB) -> ${exported.zipPath}`);
        break;
      }
      case '/import': {
        if (!value) throw new Error('Usage: /import <path.zip>');
        const imported = await session.importSession(value);
        renderer.reset();
        studio.attach(session);
        show(`Imported ${imported.format} (${imported.nodeCount} nodes, ${imported.boardEntryCount} board entries, epoch ${imported.record.blackboard.epoch}) as ${imported.record.id}`);
        break;
      }
      case '/context': {
        if (value) {
          const match = /^([\d.]+)(k|m)?$/i.exec(value.trim());
          if (!match) throw new Error('Usage: /context [tokens]');
          const multiplier = match[2]?.toLowerCase() === 'k' ? 1_000 : match[2]?.toLowerCase() === 'm' ? 1_000_000 : 1;
          const tokens = Math.floor(Number(match[1]) * multiplier);
          if (!Number.isSafeInteger(tokens) || tokens < 1) throw new Error('Context window must be a positive token count.');
          session.setContextWindow(tokens);
        }
        show(`Context compaction waterline: ${session.getActiveConfig().contextWindowTokens}`);
        break;
      }
      case '/config': {
        const ensured = session.configStore.ensureConfigFile();
        if (value === 'path') {
          show(ensured.path);
        } else if (value === 'open') {
          const editor = process.platform === 'win32'
            ? 'notepad.exe'
            : process.env.VISUAL || process.env.EDITOR || (process.platform === 'darwin' ? 'open' : 'xdg-open');
          const child = spawn(editor, [ensured.path], { detached: true, stdio: 'ignore' });
          child.unref();
          show(`${ensured.path}\n\u4fdd\u5b58\u540e\u8f93\u5165 /config \u5373\u53ef\u70ed\u91cd\u8f7d\u751f\u6548\u3002`);
        } else if (value === '' || value === 'reload') {
          session.reloadConfig();
          show(`Reloaded ${ensured.path}`);
          model();
          warnMissingKey(ctx);
        } else {
          throw new Error('Usage: /config [reload|open|path]');
        }
        break;
      }
      case '/undo':
        show((await session.undo()).message);
        break;
      case '/diff': {
        const diffs = session.getRecentDiffs();
        if (!diffs.length) show('No recent changes.');
        for (const diff of diffs) renderer.status(formatDiffCard(diff, renderer.useColor));
        break;
      }
      case '/board': {
        if (args[0] === 'json') {
          show(JSON.stringify(session.engine.exportBlackboard().entries, null, 2));
        } else if (args[0] === 'supersede') {
          const entryId = args[1];
          if (!entryId) throw new Error('Usage: /board supersede <entryId> [reason]');
          const reason = args.slice(2).join(' ') || 'manual_command_surgery';
          const outcome = session.supersedeBlackboardEntry(entryId, reason);
          if (!outcome.ok) throw new Error(outcome.error ?? `Failed to supersede ${entryId}`);
          show(`Superseded blackboard entry ${entryId} (${reason}).`);
        } else if (!value && ctx.openInspector) {
          ctx.openInspector('board');
        } else {
          const state = new FluxInspectorState();
          state.openTab('board');
          const rendered = renderInspectorDrawer({
            state,
            snapshot: session.getEngineSnapshot(),
            graph: session.getGraphSnapshot(),
            telemetry: session.getTelemetry(),
            depth: session.getDepth(),
            width: Math.max(60, (process.stdout.columns ?? 84) - 2),
            maxRows: 16,
            useColor: renderer.useColor,
          });
          renderer.status(rendered.text);
        }
        break;
      }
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
