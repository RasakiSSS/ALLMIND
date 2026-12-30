#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadDotEnv } from 'flux-mind';
import { createAllmindSession } from './agent.js';
import type { AllmindSession } from './agent.js';
import { AssetStore } from './session/assets.js';
import { exportSessionZip } from './session/export.js';
import { ConfigStore } from './config/store.js';
import { SessionStore } from './session/store.js';
import { importSessionZipFile, renderOfflineArchiveInspection } from './session/import.js';
import { INSPECTOR_TABS } from './ui/inspector.js';
import { ALLMIND_VERSION, normalizePermissionMode, parseDepthSetting, type CliParsedArgs } from './types.js';
import { WorkspaceContext } from './workspace/context.js';
import {
  commandHelp,
  handleSlashCommand,
  parseEffort,
  parsePort,
  parseProtocol,
  Studio,
  warnMissingKey,
} from './ui/commands.js';
import { TerminalRenderer } from './ui/terminal.js';
import { AllmindTui } from './ui/tui.js';

export function parseCliArgs(argv: string[]): CliParsedArgs {
  const result: CliParsedArgs = { command: 'repl', verbose: false, quiet: false, json: false };
  let index = 0;
  const command = argv[0];
  if (command === 'exec' || command === 'export' || command === 'import' || command === 'inspect') {
    result.command = command;
    index++;
  }
  for (; index < argv.length; index++) {
    const flag = argv[index]!;
    const take = (): string => {
      const value = argv[++index];
      if (!value || (value.startsWith('-') && value !== '-')) throw new Error(`Missing value for ${flag}`);
      return value;
    };
    const next = argv[index + 1];
    switch (flag) {
      case '-a':
      case '--attach':
      case '-i':
      case '--image':
        if (result.command !== 'exec' && result.command !== 'repl') throw new Error(`Unexpected argument: ${flag}`);
        if (flag === '-a' || flag === '--attach') (result.attachments ??= []).push(take());
        else (result.images ??= []).push(take());
        break;
      case '-p':
      case '--prompt':
        if (command === 'inspect' || command === 'import') throw new Error(`Unexpected argument: ${flag}`);
        result.command = 'exec';
        result.prompt = take();
        break;
      case '-c':
      case '--continue':
        result.continueLatest = true;
        break;
      case '-r':
      case '--resume':
        result.resumeSessionId = next && !next.startsWith('-') ? take() : true;
        break;
      case '--provider':
        result.providerName = take();
        break;
      case '--protocol':
        result.protocol = parseProtocol(take());
        break;
      case '--model':
        result.model = take();
        break;
      case '--effort':
        result.effort = parseEffort(take());
        break;
      case '--mode':
        result.mode = normalizePermissionMode(take());
        break;
      case '--depth':
        result.depth = parseDepthSetting(take());
        break;
      case '--tab': {
        const value = take();
        const tab = INSPECTOR_TABS.find(name => name === value);
        if (!tab) throw new Error(`Invalid --tab: ${value} (expected ${INSPECTOR_TABS.join('|')})`);
        result.inspectTab = tab;
        break;
      }
      case '--cwd':
        result.cwd = take();
        break;
      case '-o':
      case '--output':
        result.outputPath = take();
        break;
      case '--allow-outside':
        result.allowOutside = true;
        break;
      case '--base-url':
        result.baseUrl = take();
        break;
      case '--studio':
        result.enableStudio = true;
        result.studioPort = parsePort(next && /^\d+$/.test(next) ? take() : undefined);
        break;
      case '--trace':
        result.traceFile = take();
        break;
      case '-v':
      case '--verbose':
        result.verbose = true;
        break;
      case '-q':
      case '--quiet':
        result.quiet = true;
        break;
      case '--json':
        result.json = true;
        break;
      case '-h':
      case '--help':
        return { ...result, command: 'help' };
      case '-V':
      case '--version':
        return { ...result, command: 'version' };
      default:
        if (flag.startsWith('-') && flag !== '-') throw new Error(`Unknown option: ${flag}`);
        if (result.command === 'import' || result.command === 'inspect') {
          if (result.archivePath !== undefined) throw new Error(`Unexpected argument: ${flag}`);
          result.archivePath = flag;
          break;
        }
        if (result.command === 'export') {
          if (result.exportSessionId !== undefined) throw new Error(`Unexpected argument: ${flag}`);
          result.exportSessionId = flag;
          break;
        }
        if (result.prompt !== undefined) throw new Error(`Unexpected argument: ${flag}`);
        result.prompt = flag;
    }
  }
  if (result.command === 'exec') result.mode ??= 'workspace-write';
  return result;
}

function help(): string {
  return `ALLMIND v${ALLMIND_VERSION} · powered by flux-mind v3.0.0

  allmind [prompt] [options]        Interactive TUI or line REPL
  allmind exec <prompt|-> [options] Run once, or read stdin with -
  allmind export [id] [-o file.zip] Export a session as a node-split .zip archive
  allmind import <file.zip>         Save an ALLMIND or Flux Studio session in the workspace
  allmind inspect <file.zip>        Inspect an archive offline without saving it
  allmind -p, --prompt <prompt>     Run once (defaults to workspace-write)

Options
  -c, --continue                    Continue the latest workspace session
  -r, --resume [id]                 Resume by ID, unique prefix or latest
  -o, --output <path>               Output .zip path for allmind export
  --tab <topo|node|board|stats>     Select an offline inspector tab (default: topo)
  --provider <name>                 Select a configured provider
  --protocol <protocol>             openai-chat | openai-responses | anthropic | gemini
  -a, --attach <path>               Attach an image, PDF, WAV or MP3 (repeatable)
  -i, --image <path>                Attach an image (repeatable)
  --model <model>                   Override the model
  --base-url <url>                  Override the provider endpoint
  --effort <level>                  off | low | medium | high | xhigh | max | <custom> (default: off)
  --mode <mode>                     read-only | ask | workspace-write | full-access
                                    (aliases: plan, auto-edit, approve-for-me, full-auto)
  --depth <level>                   unlimited | quick (30) | standard (100) | deep (250) | long (400) | <n>
  --cwd <dir>                       Set workspace root
  --allow-outside                   Allow file access outside the workspace
  --studio [port]                   Start Flux Studio (default 4399)
  --trace <file>                    Write an engine trace
  -v, --verbose                     Show detailed trace events
  -q, --quiet                       Hide trace and diff output
  --json                            Print JSON results or newline-delimited events
  -h, --help                        Show help
  -V, --version                     Print version

Interactive commands (Tab completes / commands and @ files)
${commandHelp()}`;
}

async function lineRepl(session: AllmindSession, renderer: TerminalRenderer, studio: Studio, prompt?: string) {
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  let exiting = false;
  const ctx = {
    session,
    renderer,
    studio,
    exit() {
      exiting = true;
      lines.close();
    },
  };
  const missing = warnMissingKey(ctx);
  const interrupt = () => {
    if (session.engine.isQuiescent()) ctx.exit();
    else session.stop('ctrl_c');
  };
  process.on('SIGINT', interrupt);
  try {
    const inputs = lines[Symbol.asyncIterator]();
    if (prompt && !missing) await session.submit(prompt);
    while (!exiting) {
      const line = await inputs.next();
      if (line.done) break;
      const text = line.value.trim();
      if ((!text && !session.getStagedAssets().length) || await handleSlashCommand(text, ctx)) continue;
      if (!warnMissingKey(ctx)) await session.submit(text);
    }
    if (!exiting && !session.engine.isQuiescent()) await session.engine.waitForQuiescence();
  } finally {
    process.off('SIGINT', interrupt);
    lines.close();
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.command === 'help' || args.command === 'version') {
    console.log(args.command === 'help' ? help() : ALLMIND_VERSION);
    return;
  }
  if (args.command === 'inspect') {
    if (!args.archivePath) throw new Error('Usage: allmind inspect <file.zip> [--tab topo|node|board|stats] [--json]');
    const imported = await importSessionZipFile(path.resolve(process.cwd(), args.archivePath));
    const { format, record: session, engineArchive: { counters, energyLedger } } = imported;
    console.log(args.json
      ? JSON.stringify({ format, session, counters, energyLedger }, null, 2)
      : renderOfflineArchiveInspection(imported, {
          tab: args.inspectTab ?? 'topo',
          width: Math.max(60, (process.stdout.columns ?? 88) - 2),
          maxRows: 20,
          useColor: Boolean(process.stdout.isTTY && !process.env.NO_COLOR),
        }));
    return;
  }
  if (args.command === 'import') {
    if (!args.archivePath) throw new Error('Usage: allmind import <file.zip> [--cwd <dir>]');
    const archiveFile = path.resolve(process.cwd(), args.archivePath);
    const info = await new WorkspaceContext({ workspaceRoot: args.cwd }).inspect();
    const { workspaceRoot, gitBranch } = info;
    const { format, record, nodeCount, boardEntryCount, assetBlobs } = await importSessionZipFile(archiveFile, { workspaceRoot, gitBranch });
    const store = new SessionStore();
    const assets = new AssetStore({ workspaceRoot });
    for (const blob of assetBlobs) await assets.restoreArchiveAsset(blob.asset, blob.bytes);
    // An imported archive must not grant broader permissions on a later resume.
    record.mode = new ConfigStore().load().defaultMode;
    const originalId = record.id;
    while (store.loadSession(workspaceRoot, record.id)) {
      record.id = `${originalId}-${randomBytes(2).toString('hex')}`;
    }
    store.saveSession(record);
    console.log(args.json
      ? JSON.stringify({ format, sessionId: record.id, nodeCount, boardEntryCount }, null, 2)
      : `Imported ${format} (${nodeCount} nodes, ${boardEntryCount} board entries) as ${record.id}. Resume with allmind -r ${record.id}`);
    return;
  }
  if (args.command === 'export') {
    const workspace = new WorkspaceContext({ workspaceRoot: args.cwd });
    const store = new SessionStore();
    const record = args.exportSessionId
      ? store.loadSession(workspace.workspaceRoot, args.exportSessionId)
      : store.loadLatestSession(workspace.workspaceRoot);
    if (!record) {
      throw new Error(args.exportSessionId
        ? `Session not found: ${args.exportSessionId}`
        : `No saved sessions found for workspace: ${workspace.workspaceRoot}`);
    }
    const assetStore = new AssetStore({ workspaceRoot: workspace.workspaceRoot });
    assetStore.registerExisting(record.assets);
    for (const entry of record.blackboard.entries) assetStore.registerExisting(entry.assets);
    const exported = await exportSessionZip(record, {
      assetStore,
      outputPath: args.outputPath,
      defaultDir: process.cwd(),
    });
    console.log(`Exported session ${record.id} (${exported.nodeCount} nodes, ${(exported.byteLength / 1024).toFixed(1)} KB) -> ${exported.zipPath}`);
    return;
  }
  loadDotEnv();
  const exec = args.command === 'exec';
  const interactive = !exec && !args.json && process.stdin.isTTY && process.stdout.isTTY;
  const renderer = new TerminalRenderer(process.stdout, exec ? process.stderr : process.stdout, args.verbose, args.quiet);
  const studio = new Studio();
  let tui: AllmindTui | undefined;
  const json = (event: unknown) => console.log(JSON.stringify(event));
  if (args.json) renderer.setSink(text => json({ type: 'status', text }));
  const session = await createAllmindSession({
    workspaceRoot: args.cwd,
    mode: args.mode,
    depth: args.depth,
    allowOutsideWorkspace: args.allowOutside,
    continueLatest: args.continueLatest,
    resumeSessionId: args.resumeSessionId,
    providerName: args.providerName,
    protocol: args.protocol,
    model: args.model,
    effort: args.effort,
    baseUrl: args.baseUrl,
    traceFilePath: args.traceFile,
    onSurface(output) {
      if (args.json) json({ type: 'surface', output });
      else renderer.onSurface(output);
    },
    onStream(event) {
      if (!args.json) renderer.onStream(event);
      else if (!args.quiet) json({ type: 'stream', event });
    },
    onFileDiff(record) {
      if (!args.json) renderer.onFileDiff(record);
      else if (!args.quiet) json({ type: 'diff', record });
    },
    onTrace(event) {
      tui?.onTrace(event);
      if (!args.json) renderer.onTrace(event);
      else if (!args.quiet) json({ type: 'trace', event });
    },
  });
  session.configStore.ensureConfigFile();

  try {
    if (exec && !session.getActiveConfig().hasApiKey) {
      const key = session.getActiveConfig().apiKeyEnv ?? 'LLM_API_KEY';
      console.error(`Missing API key. Set ${key} in the environment or .env, or select --provider <name>.`);
      process.exitCode = 1;
      return;
    }
    for (const file of args.attachments ?? []) await session.stageFile(path.resolve(process.cwd(), file));
    for (const image of args.images ?? []) await session.stageImageFile(path.resolve(process.cwd(), image));
    if (args.enableStudio) {
      const port = await studio.start(session, args.studioPort);
      renderer.status(`Studio: http://127.0.0.1:${port}`);
    }
    if (interactive) {
      tui = new AllmindTui(session, renderer, studio);
      await tui.run(args.prompt);
    } else if (!exec) {
      await lineRepl(session, renderer, studio, args.prompt);
    } else {
      let prompt = args.prompt ?? '';
      if (prompt === '-') {
        process.stdin.setEncoding('utf8');
        prompt = '';
        for await (const chunk of process.stdin) prompt += chunk;
      }
      if (!prompt.trim() && !session.getStagedAssets().length) throw new Error('Provide a prompt or use allmind exec - to read stdin.');
      await session.submit(prompt);
      await session.engine.waitForQuiescence();
      if (session.engine.getStatus().totalThoughtErrors && !session.engine.getSnapshot().surfaces.passed.length) {
        process.exitCode = 1;
      }
    }
  } finally {
    if (!tui) {
      session.dispose();
      await studio.close();
    }
  }
}

const entry = process.argv[1];
if (entry) {
  let entryPath = path.resolve(entry);
  let modulePath = fileURLToPath(import.meta.url);
  try {
    const fs = await import('node:fs/promises');
    entryPath = await fs.realpath(entryPath);
    modulePath = await fs.realpath(modulePath);
  } catch {
    // Keep the resolved paths when realpath is unavailable.
  }
  if (entryPath === modulePath) void main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
