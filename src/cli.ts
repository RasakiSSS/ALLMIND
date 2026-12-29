#!/usr/bin/env node
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadDotEnv } from 'flux-mind';
import { createAllmindSession } from './agent.js';
import type { AllmindSession } from './agent.js';
import { exportSessionZip } from './session/export.js';
import { SessionStore } from './session/store.js';
import { normalizePermissionMode, parseDepthSetting, type CliParsedArgs } from './types.js';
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
  if (argv[0] === 'exec') {
    result.command = 'exec';
    index++;
  } else if (argv[0] === 'export') {
    result.command = 'export';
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
      case '-p':
      case '--prompt':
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
  return `ALLMIND v0.4.0 · powered by flux-mind v3.0.0

  allmind [prompt] [options]        Interactive TUI or line REPL
  allmind exec <prompt|-> [options] Run once, or read stdin with -
  allmind export [id] [-o file.zip] Export a session as a node-split .zip archive
  allmind -p, --prompt <prompt>     Run once (defaults to workspace-write)

Options
  -c, --continue                    Continue the latest workspace session
  -r, --resume [id]                 Resume by ID, unique prefix or latest
  -o, --output <path>               Output .zip path for allmind export
  --provider <name>                 Select a configured provider
  --protocol <protocol>             openai-chat | openai-responses | anthropic | gemini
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
  --json                            Print newline-delimited JSON events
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
      if (!text || await handleSlashCommand(text, ctx)) continue;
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
    console.log(args.command === 'help' ? help() : '0.4.0');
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
    const exported = await exportSessionZip(record, {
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
      if (!prompt.trim()) throw new Error('Provide a prompt or use allmind exec - to read stdin.');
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
