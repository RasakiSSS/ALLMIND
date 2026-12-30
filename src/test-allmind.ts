import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { LLMInferInput, LLMProvider } from 'flux-mind';
import { PassThrough } from 'node:stream';
import { inspectMediaBuffer, parseDroppedMediaPath, MAX_PDF_BYTES, hasMediaHeader } from './media/media.js';
import { AssetStore } from './session/assets.js';
import { inspectImageBuffer, MAX_IMAGE_BYTES, parseDroppedImagePath, formatByteSize } from './media/image.js';
import { estimateMessagesTokens } from './telemetry/estimator.js';
import { decodeSessionArchiveZip, readZipBuffer, createLLMProvider, encodeSessionArchiveZip, ToolRegistry } from 'flux-mind';
import { ConfigStore } from './config/store.js';
import { parseConfigToml, serializeConfigToml } from './config/toml.js';
import { fetchProviderModels } from './config/models.js';
import { ApprovalBroker, extractCommandPrefix, isHighRiskOrOutsideShellCommand, isSafeReadOnlyShellCommand } from './security/approvals.js';
import { SessionStore } from './session/store.js';
import { createCodingTools } from './tools/index.js';
import { ALLMIND_VERSION, normalizePermissionMode, type ApprovalRequest, type ApprovalDecision } from './types.js';
import { handleSlashCommand, Studio } from './ui/commands.js';
import { applyCompletion, completeSlashCommand, extractAtMentionToken, formatFileMention } from './ui/completer.js';
import { formatDiffCard, formatToolDispatch, formatToolDone } from './ui/diff-view.js';
import { TerminalRenderer } from './ui/terminal.js';
import { AllmindTui, ComposerState } from './ui/tui.js';
import { buildUnifiedDiff } from './utils/diff.js';
import { WorkspaceContext } from './workspace/context.js';
import { createAllmindSession, MutableLLMProvider } from './agent.js';
import { parseCliArgs } from './cli.js';
import { WorkspacePolicy } from './security/policy.js';
import { registerFsTools } from './tools/fs-tools.js';
import { registerShellTool } from './tools/shell-tool.js';
import { TelemetryTracker } from './telemetry/tracker.js';
import { extractUsageFromPayload } from './telemetry/fetch-tap.js';
import { formatTelemetryCard, formatTelemetryStrip } from './telemetry/format.js';
import { formatLogoBanner, renderMarkdown } from './ui/markdown.js';
import { buildDepthPicker, buildEffortPicker, buildModePicker, SelectPicker, StepWizard } from './ui/picker.js';
import { FluxInspectorState, formatEnginePulseStrip, renderInspectorDrawer } from './ui/inspector.js';
import { decodeSessionZipBuffer, renderOfflineArchiveInspection } from './session/import.js';
import { createZipArchive, readZipArchive } from './utils/zip.js';

function pngHeader(width = 32, size = 24) {
  const bytes = Buffer.alloc(size);
  bytes.write('89504e470d0a1a0a0000000d49484452', 'hex');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(16, 20);
  return bytes;
}

const pdf = Buffer.from('%PDF-1.7\n<</Type /Pages>>\n<</Type /Page>>\n<</Type/Page>>\n%%EOF');
const mp3 = Buffer.from('49443304000000000000', 'hex');
function pcmWav() {
  const bytes = Buffer.alloc(44 + 8000);
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(8000, 28);
  bytes.writeUInt16LE(1, 32);
  bytes.writeUInt16LE(8, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(8000, 40);
  return bytes;
}

let passed = 0;
async function check(name: string, test: () => Promise<void> | void): Promise<void> {
  await test();
  passed += 1;
  console.log(`PASS ${name}`);
}
function tool(name: string, args: Record<string, unknown>) {
  return { id: `call-${name}`, name, args };
}
function scriptedProvider(run: (input: LLMInferInput) => Promise<{
  content: string;
  toolCalls: ReturnType<typeof tool>[];
}>): LLMProvider {
  return { name: 'offline-script', inferStep: run };
}

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'allmind-test-'));
const savedEnv = { ...process.env };
for (const name of Object.keys(process.env)) {
  if (/^(LLM_|ALLMIND_|GEMINI_|GOOGLE_API_KEY|OPENAI_|ANTHROPIC_|DEEPSEEK_)/i.test(name)) {
    delete process.env[name];
  }
}
process.env.ALLMIND_HOME = temp;
try {
  const root = path.join(temp, 'workspace');
  const outside = path.join(temp, 'outside');
  await fs.mkdir(root);
  await fs.mkdir(outside);
  await fs.mkdir(path.join(root, '.git'));
  const policy = new WorkspacePolicy({ workspaceRoot: root });
  const registry = new ToolRegistry();
  registerFsTools(registry, policy);
  registerShellTool(registry, policy, { defaultTimeoutMs: 3000 });
  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> => {
    const definition = registry.get(name);
    assert.ok(definition);
    const result = await definition.execute(args, signal);
    return typeof result === 'string' ? result : result.output;
  };

  await check('WorkspacePolicy containment and protected paths', async () => {
    assert.equal((await policy.resolvePath('inside', 'read')).relPath, 'inside');
    assert.equal((await policy.resolvePath(root, 'read')).relPath, '.');
    await assert.rejects(policy.resolvePath('../outside', 'read'));
    await assert.rejects(policy.resolvePath('.git/config', 'write'));
    for (const secret of ['.env', '.env.local']) await assert.rejects(policy.resolvePath(secret, 'read'));
    assert.equal((await policy.resolvePath('.env.example', 'read')).relPath, '.env.example');
    const link = path.join(root, 'escape');
    try {
      await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
      await assert.rejects(policy.resolvePath('escape/new', 'write'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    }
  });

  await check('Permission mode gates tools', async () => {
    policy.setMode('read-only');
    await call('list_dir', {});
    await call('run_shell', { command: 'pwd' });
    await assert.rejects(call('write_file', { path: 'a', content: 'x' }));
    await assert.rejects(call('edit_file', { path: 'a', oldText: 'x', newText: 'y' }));
    await assert.rejects(call('run_shell', { command: 'echo nope' }));
    policy.setMode('workspace-write');
    await call('write_file', { path: 'a', content: 'x' });
    await assert.rejects(call('write_file', { path: '../outside/ext.txt', content: 'blocked' }));
    policy.setMode('full-access');
    assert.equal(policy.isAllowOutsideWorkspace(), true);
    await call('write_file', { path: '../outside/ext.txt', content: 'allowed' });
    assert.match(await call('read_file', { path: '../outside/ext.txt' }), /allowed/);
    policy.setMode('workspace-write');
    assert.equal(policy.isAllowOutsideWorkspace(), false);
    await assert.rejects(call('read_file', { path: '../outside/ext.txt' }));
  });

  await check('File tools write, read, edit, list, and search', async () => {
    await call('write_file', { path: 'lines.txt', content: 'one\r\ntwo\r\nthree' });
    assert.equal(await fs.readFile(path.join(root, 'lines.txt'), 'utf8'), 'one\ntwo\nthree');
    await assert.rejects(call('write_file', { path: 'lines.txt', content: 'x', overwrite: false }));
    assert.match(await call('read_file', { path: 'lines.txt', startLine: 2, endLine: 2 }), /2: two/);
    await fs.writeFile(path.join(root, 'crlf.txt'), 'alpha\r\nbeta\r\n');
    await call('edit_file', { path: 'crlf.txt', edits: [{ oldText: 'alpha', newText: 'A' }, { oldText: 'beta', newText: 'B' }] });
    assert.equal(await fs.readFile(path.join(root, 'crlf.txt'), 'utf8'), 'A\r\nB\r\n');
    for (const edit of [{ oldText: 'A', newText: 'z' }, { oldText: 'missing', newText: 'z' }]) {
      await fs.writeFile(path.join(root, 'amb.txt'), 'A A');
      await assert.rejects(call('edit_file', { path: 'amb.txt', ...edit }));
      assert.equal(await fs.readFile(path.join(root, 'amb.txt'), 'utf8'), 'A A');
    }
    await fs.writeFile(path.join(root, 'binary'), 'a\0b');
    await assert.rejects(call('read_file', { path: 'binary' }));
    await fs.mkdir(path.join(root, 'node_modules'));
    await fs.writeFile(path.join(root, 'node_modules', 'hidden.txt'), 'needle');
    await fs.writeFile(path.join(root, 'find.test.ts'), 'needle here');
    assert.match(await call('search_files', { pattern: 'needle', filePattern: '*.test.?s' }), /find.test.ts:1/);
    assert.doesNotMatch(await call('search_files', { pattern: 'needle' }), /node_modules/);
    assert.match(await call('list_dir', { path: '.', includeHidden: true }), /find.test.ts/);
  });

  await check('Shell UTF-8 and nonzero exit capture', async () => {
    const command = process.platform === 'win32' ? "[Console]::Write('你好ALLMIND')" : "printf '你好ALLMIND'";
    assert.match(await call('run_shell', { command }), /你好ALLMIND/);
    assert.match(await call('run_shell', { command: 'exit 7' }), /exit_code: 7/);
  });

  await check('Shell abort kills running command', async () => {
    const controller = new AbortController();
    const pending = call('run_shell', {
      command: process.platform === 'win32'
        ? 'Start-Sleep -Milliseconds 750; Set-Content -Path abort-marker.txt -Value finished'
        : 'sleep 0.75; printf finished > abort-marker.txt',
    }, controller.signal);
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(pending, /Shell command aborted/);
    await new Promise(resolve => setTimeout(resolve, 1500));
    await assert.rejects(fs.stat(path.join(root, 'abort-marker.txt')), { code: 'ENOENT' });
  });

  await check('Session follow-up injects after quiescence', async () => {
    const provider: LLMProvider = {
      name: 'offline-idle',
      async inferStep() { return { content: '', toolCalls: [] }; },
    };
    const session = await createAllmindSession({ homeDir: temp, workspaceRoot: root, provider });
    try {
      await session.submit('first');
      await session.engine.waitForQuiescence();
      const followup = await session.submit('follow up');
      assert.equal(followup.kind, 'injected');
      await session.engine.waitForQuiescence();
    } finally {
      session.dispose();
    }
  });

  await check('Post-edit read_file returns fresh disk content', async () => {
    await fs.writeFile(path.join(root, 'note.txt'), 'version=1\n');
    let step = 0;
    const provider = scriptedProvider(async (input) => {
      step += 1;
      if (step === 1) return { content: '', toolCalls: [tool('read_file', { path: 'note.txt' })] };
      if (step === 2) return { content: '', toolCalls: [tool('edit_file', { path: 'note.txt', oldText: 'version=1', newText: 'version=2' })] };
      if (step === 3) return { content: '', toolCalls: [tool('read_file', { path: 'note.txt' })] };
      const userMessage = input.messages.find((message) => message.role === 'user');
      assert.ok(userMessage && typeof userMessage.content === 'string');
      const payload = JSON.parse(userMessage.content) as {
        blackboard: Array<{ id: string; type: string; content: string }>;
        incomingRelay?: { completedTools: Array<{ boardEntryId: string }> };
      };
      const pinnedId = payload.incomingRelay?.completedTools[0]?.boardEntryId;
      const latestResult = payload.blackboard.find(entry => entry.id === pinnedId);
      assert.ok(latestResult, 'Expected pinned tool_result in relay thought blackboard slice');
      assert.match(latestResult.content, /version=2/);
      assert.doesNotMatch(latestResult.content, /version=1/);
      return { content: '', toolCalls: [tool('surface', { message: 'fresh-read-ok', urgency: 'final' })] };
    });
    const surfaces: string[] = [];
    const session = await createAllmindSession({ homeDir: temp, workspaceRoot: root, provider, onSurface: (surface) => surfaces.push(surface.message) });
    try {
      await session.submit('update the note');
      await session.engine.waitForQuiescence(5000);
      assert.ok(surfaces.includes('fresh-read-ok'));
      assert.equal(await fs.readFile(path.join(root, 'note.txt'), 'utf8'), 'version=2\n');
    } finally {
      session.dispose();
    }
  });

  await check('Epoch bump blocks a stale in-flight write', async () => {
    const traces: string[] = [];
    let delayed = false;
    let signalEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    let releaseStep!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStep = resolve;
    });
    const provider = scriptedProvider(async () => {
      if (!delayed) {
        delayed = true;
        signalEntered();
        await gate;
        return { content: '', toolCalls: [tool('write_file', { path: 'stale.txt', content: 'should-not-exist' })] };
      }
      return { content: '', toolCalls: [] };
    });
    const session = await createAllmindSession({ homeDir: temp, workspaceRoot: root, provider, onTrace: (event) => traces.push(event.type) });
    try {
      await session.submit('initial task');
      await entered;
      await session.submit('override: do not write');
      releaseStep();
      await session.engine.waitForQuiescence(5000);
      assert.ok(traces.includes('TOOL_BLOCKED_STALE_WRITE'));
      await assert.rejects(fs.stat(path.join(root, 'stale.txt')));
    } finally {
      session.dispose();
    }
  });

  const options = { workspaceRoot: root, homeDir: temp };
  const offline = scriptedProvider(async () => ({ content: '', toolCalls: [] }));

  await check('Mode defaults, aliases and strict command classification', () => {
    assert.equal(normalizePermissionMode(), 'workspace-write');
    assert.equal(normalizePermissionMode('plan'), 'read-only');
    assert.equal(normalizePermissionMode('auto-edit'), 'workspace-write');
    assert.equal(normalizePermissionMode('approve-for-me'), 'workspace-write');
    assert.equal(normalizePermissionMode('ask-for-approval'), 'ask');
    assert.equal(normalizePermissionMode('full-auto'), 'full-access');
    assert.throws(() => normalizePermissionMode('invalid'), /Invalid permission mode/);
    for (const mode of ['read-only', 'ask', 'workspace-write', 'full-access']) {
      assert.equal(normalizePermissionMode(mode), mode);
    }
    for (const command of ['git status -sb', 'git diff', 'git log --oneline', 'pwd', 'node -v', 'tsc --noEmit']) {
      assert.ok(isSafeReadOnlyShellCommand(command), command);
    }
    for (const command of ['ls > x', 'pwd; ls', 'git branch new', 'git diff --output=x', 'ls | echo', 'node script']) {
      assert.ok(!isSafeReadOnlyShellCommand(command), command);
    }
    for (const command of ['npm test', 'tsx src/test-allmind.ts', 'echo hello', 'git status -sb']) {
      assert.ok(!isHighRiskOrOutsideShellCommand(command, root), command);
    }
    for (const command of ['rm -rf dist', 'Remove-Item a.txt', 'git push', 'git reset --hard', 'curl https://example.invalid', 'npm install x', 'cat ../outside/file']) {
      assert.ok(isHighRiskOrOutsideShellCommand(command, root), command);
    }
    assert.equal(extractCommandPrefix('npm run build -- --watch'), 'npm run build');
  });

  await check('Shell decisions, workspace prefixes and ask-mode file previews', async () => {
    const broker = new ApprovalBroker(options);
    const guard = new WorkspacePolicy(options);
    const tools = createCodingTools(guard, { approvals: broker });
    const shell = (command: string) => tools.get('run_shell')!.execute({ command });
    const requests: ApprovalRequest[] = [];
    let decision: ApprovalDecision = 'allow_once';
    broker.setHandler(async request => {
      requests.push(request);
      return decision;
    });
    await shell('pwd');
    await shell('echo routine');
    assert.equal(requests.length, 0);
    await shell('echo ../first');
    assert.equal(requests.length, 1);
    decision = 'allow_prefix';
    await shell('echo ../second');
    await shell('echo ../third');
    assert.equal(requests.length, 2);
    const restored = new ApprovalBroker(options);
    assert.ok(restored.isPrefixAllowed('echo ../fourth'));
    assert.ok(!restored.isPrefixAllowed('echoes'));
    assert.ok(!restored.isPrefixAllowed('echo x && pwd'));
    assert.ok(!new ApprovalBroker({ ...options, workspaceRoot: outside }).isPrefixAllowed('echo ../fourth'));
    decision = 'deny';
    await assert.rejects(shell('curl https://example.invalid'), /Permission denied/);
    guard.setMode('ask');
    await assert.rejects(shell('pwd'), /Permission denied/);
    await assert.rejects(shell('echo fifth'), /Permission denied/);
    const target = path.join(root, 'ask.txt');
    await fs.writeFile(target, 'old\n');
    const edit = () => tools.get('edit_file')!.execute({ path: 'ask.txt', oldText: 'old', newText: 'new' });
    await assert.rejects(edit(), /Permission denied/);
    assert.equal(await fs.readFile(target, 'utf8'), 'old\n');
    assert.equal(requests.at(-1)?.kind, 'file_edit');
    assert.match(requests.at(-1)?.diffText ?? '', /-old\n\+new/);
    decision = 'allow_once';
    await edit();
    assert.equal(await fs.readFile(target, 'utf8'), 'new\n');
    decision = 'deny';
    guard.setMode('full-access');
    const countBeforeFull = requests.length;
    await shell('echo ../full-access-ok');
    assert.equal(requests.length, countBeforeFull);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(broker.requestApproval({
      kind: 'shell', toolName: 'run_shell', summary: 'never',
    }, controller.signal), /abort/i);
  });

  await check('Undo creation and exact CRLF edits, diff counts and formatting', async () => {
    const session = await createAllmindSession({ ...options, provider: offline });
    try {
      const file = path.join(root, 'undo.txt');
      await session.tools.get('write_file')!.execute({ path: file, content: 'hi\n' });
      assert.equal(session.getRecentDiffs()[0]?.added, 1);
      assert.ok((await session.undo()).ok);
      await assert.rejects(fs.stat(file), { code: 'ENOENT' });
      await fs.writeFile(file, 'one\r\ntwo\r\n');
      await session.tools.get('edit_file')!.execute({ path: file, oldText: 'one', newText: 'A\nB' });
      const record = session.getRecentDiffs()[0]!;
      assert.deepEqual([record.added, record.removed], [2, 1]);
      assert.match(formatDiffCard(record, false), /✎ undo.txt \(\+2 \/ -1\)/);
      assert.match(formatDiffCard(record, true), /\x1b\[32m\+A/);
      assert.ok((await session.undo()).ok);
      assert.equal(await fs.readFile(file, 'utf8'), 'one\r\ntwo\r\n');
      assert.equal((await session.undo()).ok, false);
      const diff = buildUnifiedDiff('a', 'a\nb\nc\nd\n', 'x\nb\nc\ny\n', 0);
      assert.equal(diff.added, 2);
      assert.equal(diff.removed, 2);
      assert.equal(diff.diffText.match(/^@@/gm)?.length, 2);
      const large = 'x\n'.repeat(150000);
      assert.equal(buildUnifiedDiff('a', large, large + 'z\n').added, 1);
      const huge = { ...record, diffText: '+new\n'.repeat(100) };
      assert.match(formatDiffCard(huge, false), /truncated/);
      assert.equal(formatToolDispatch('search_files', { pattern: 'abc', path: 'src' }, false), '  ├─ Search "abc" in src');
      assert.equal(formatToolDispatch('run_shell', { command: 'pwd' }, false), '  ├─ Run pwd');
      assert.match(formatToolDone('edit_file', false, 20, false), /✗ edit_file.*20ms/);
    } finally {
      session.dispose();
    }
  });

  await check('Isolated profiles, protocol factories, primary and probe routing', async () => {
    const store = new ConfigStore({ homeDir: path.join(temp, 'profiles') });
    assert.deepEqual(Object.keys(store.load().providers), ['openai', 'deepseek']);
    store.upsertProvider({
      name: 'local',
      protocol: 'openai-chat',
      baseUrl: 'https://example.invalid/v1',
      defaultModel: 'main',
      reasoningEffort: 'high',
      apiKey: 'offline',
      stream: false,
    });
    store.setDefaultProvider('local');
    const fresh = new ConfigStore({ homeDir: store.getHomeDir() });
    assert.equal(fresh.load().defaultProvider, 'local');
    const config = fresh.resolveActiveProvider({ probeModel: 'probe' });
    assert.equal(config.reasoningEffort, 'high');
    assert.equal(config.model, 'main');
    for (const protocol of ['openai-chat', 'openai-responses', 'anthropic', 'gemini'] as const) {
      const llm = createLLMProvider({ protocol, apiKey: 'offline', reasoningEffort: 'medium' });
      assert.ok(llm.name);
    }
    const previousFetch = globalThis.fetch;
    const models: string[] = [];
    globalThis.fetch = async (_url, init) => {
      models.push(JSON.parse(String(init?.body)).model);
      return Response.json({ choices: [{ message: { content: 'offline' } }] });
    };
    try {
      const router = new MutableLLMProvider(config, 'offline');
      const run = (parentId: string | null) => router.inferStep({
        packet: { parentId } as LLMInferInput['packet'],
        step: 1,
        maxSteps: 1,
        messages: [],
        tools: [],
      });
      await run(null);
      await run('parent');
      router.configure({ model: 'changed', probeModel: 'new-probe' });
      await run(null);
      await run('parent');
      assert.deepEqual(models, ['main', 'probe', 'changed', 'new-probe']);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  await check('TOML configuration round-trip, comments and migration file creation', async () => {
    const raw = `# global comment
version = 1
default_provider = "my-proxy" # inline comment
default_mode = "workspace-write"
[providers."my-proxy"]
protocol = "openai-chat"
base_url = "https://example.test/v1#fragment"
api_key = 'literal#key'
default_model = "custom"
models = [
  "one", # an array comment
  "two",
]
context_window_tokens = 272_000
stream = true
`;
    const parsed = parseConfigToml(raw);
    assert.equal(parsed.defaultProvider, 'my-proxy');
    assert.equal(parsed.providers?.['my-proxy']?.baseUrl, 'https://example.test/v1#fragment');
    assert.equal(parsed.providers?.['my-proxy']?.apiKey, 'literal#key');
    assert.deepEqual(parsed.providers?.['my-proxy']?.models, ['one', 'two']);
    assert.equal(parsed.providers?.['my-proxy']?.contextWindowTokens, 272_000);
    const config = { version: 1 as const, defaultProvider: 'my-proxy', defaultMode: 'workspace-write' as const, providers: parsed.providers as NonNullable<typeof parsed.providers> };
    const serialized = serializeConfigToml(config);
    assert.deepEqual(parseConfigToml(serialized), config);
    const store = new ConfigStore({ homeDir: path.join(temp, 'toml-home') });
    const ensured = store.ensureConfigFile();
    assert.equal(ensured.created, true);
    assert.match(await fs.readFile(ensured.path, 'utf8'), /# ALLMIND global configuration/);
    assert.deepEqual(Object.keys(store.load().providers), ['openai', 'deepseek']);
    assert.equal(store.ensureConfigFile().created, false);
  });

  await check('Config hot reload and transient protocol defaults', async () => {
    const homeDir = path.join(temp, 'reload-home');
    const session = await createAllmindSession({ homeDir, workspaceRoot: root, provider: offline });
    try {
      const store = session.configStore;
      const config = store.load();
      config.providers.openai!.apiKey = 'sk-test-key';
      config.providers.openai!.defaultModel = 'gpt-reloaded';
      store.save(config);
      const refreshed = session.reloadConfig();
      assert.equal(refreshed.apiKey, 'sk-test-key');
      assert.equal(refreshed.model, 'gpt-reloaded');
      assert.equal(session.getActiveConfig().model, 'gpt-reloaded');
      assert.equal(store.resolveActiveProvider({ protocol: 'anthropic' }).protocol, 'anthropic');
      assert.equal(store.resolveActiveProvider({ protocol: 'gemini' }).protocol, 'gemini');
    } finally {
      session.dispose();
    }
  });

  await check('Instruction order, fuzzy matching and protected file expansion', async () => {
    await fs.writeFile(path.join(temp, 'AGENTS.md'), 'global rules');
    await fs.writeFile(path.join(root, 'AGENTS.md'), 'workspace rules');
    await fs.writeFile(path.join(root, 'ALLMIND.md'), 'local rules');
    await fs.writeFile(path.join(root, '.env'), 'never show this');
    await fs.writeFile(path.join(root, 'example.ts'), 'export const value = 7;');
    const workspace = new WorkspaceContext(options);
    const info = await workspace.inspect();
    assert.equal(info.instructionFiles.length, 3);
    assert.match(info.instructionsText, /global rules.*workspace rules.*local rules/s);
    assert.equal((await workspace.fuzzyMatchFiles('exmts'))[0], 'example.ts');
    const input = 'user@example.ts @example.ts @.env @example.ts @../outside';
    const result = await workspace.expandAtFileMentions(input, policy);
    assert.deepEqual(result.referencedFiles, ['example.ts']);
    assert.match(result.expandedText, /<referenced_file path="example.ts">\nexport const value = 7;/);
    assert.doesNotMatch(result.expandedText, /never show/);
    await fs.writeFile(path.join(root, 'two words.md'), 'quoted file');
    const quoted = await workspace.expandAtFileMentions(formatFileMention('two words.md'), policy);
    assert.deepEqual(quoted.referencedFiles, ['two words.md']);
    assert.match(quoted.expandedText, /quoted file/);
    assert.doesNotMatch(await call('search_files', { pattern: 'never show' }), /never show/);
    assert.ok(!(await workspace.listWorkspaceFiles()).some(file => file.startsWith('node_modules/')));
  });

  await check('Hot swap and resume preserve blackboard across engines', async () => {
    const session = await createAllmindSession({ ...options, provider: offline });
    const store = new SessionStore(options);
    const id = session.getSessionRecord().id;
    try {
      await session.submit('inspect @example.ts');
      await session.engine.waitForQuiescence(5000);
      const engine = session.engine;
      const board = engine.exportBlackboard();
      assert.match(JSON.stringify(board), /referenced_file/);
      assert.deepEqual(store.loadSession(root, id)?.blackboard, JSON.parse(JSON.stringify(board)));
      assert.equal(session.getTelemetry().questionCount, 1);
      assert.ok(session.getTelemetry().generationCount > 0);
      assert.ok(session.getTelemetry().cumOutputTokens > 0);
      assert.equal(store.loadSession(root, id)?.telemetry?.questionCount, 1);
      session.setProvider('deepseek');
      session.setModel('offline-model');
      session.setReasoningEffort('high');
      assert.equal(session.engine, engine);
      assert.deepEqual(engine.exportBlackboard(), board);
      session.renameSession('Saved task');
    } finally {
      session.dispose();
    }
    const restored = await createAllmindSession({ ...options, provider: offline });
    try {
      const saved = restored.resumeSession(id.slice(0, -1));
      assert.equal(saved?.title, 'Saved task');
      assert.equal(restored.getActiveConfig().model, 'offline-model');
      assert.equal(restored.getActiveConfig().reasoningEffort, 'high');
      assert.deepEqual(JSON.parse(JSON.stringify(restored.engine.exportBlackboard())), saved?.blackboard);
      assert.ok(restored.getTelemetry().questionCount >= 1);
      assert.ok(restored.getTelemetry().generationCount > 0);
      assert.ok(restored.getTelemetry().cumOutputTokens > 0);
      assert.equal((await restored.submit('continue')).kind, 'injected');
      await restored.engine.waitForQuiescence(5000);
      assert.equal(store.loadSession(root, id)?.turns.filter(turn => turn.kind === 'user').length, 2);
      assert.equal(store.loadLatestSession(root)?.id, id);
    } finally {
      restored.dispose();
    }
    const resumed = await createAllmindSession({
      ...options,
      provider: offline,
      resumeSessionId: id,
      providerName: 'openai',
      model: 'override',
      effort: 'low',
      mode: 'plan',
    });
    try {
      assert.equal(resumed.getActiveConfig().providerName, 'openai');
      assert.equal(resumed.getActiveConfig().model, 'override');
      assert.equal(resumed.getActiveConfig().reasoningEffort, 'low');
      assert.equal(resumed.policy.getMode(), 'read-only');
      assert.equal(resumed.getSessionRecord().id, id);
    } finally {
      resumed.dispose();
    }
  });

  await check('Engine streams reasoning and partial surface exactly once', async () => {
    const out = new PassThrough();
    const trace = new PassThrough();
    const renderer = new TerminalRenderer(out, trace);
    const events: string[] = [];
    const provider = scriptedProvider(async input => {
      input.onDelta?.({ kind: 'reasoning', delta: 'Checking results' });
      for (const delta of ['{"message":"streamed ', 'answer"}']) {
        input.onDelta?.({ kind: 'tool_args', toolName: 'surface', toolCallIndex: 0, delta });
      }
      return {
        content: '',
        toolCalls: [tool('surface', { message: 'streamed answer', urgency: 'final' })],
      };
    });
    const session = await createAllmindSession({
      ...options,
      provider,
      onStream(event) {
        events.push(event.kind);
        renderer.onStream(event);
      },
      onSurface: output => renderer.onSurface(output),
      onTrace: event => renderer.onTrace(event),
    });
    try {
      await session.submit('stream a response');
      await session.engine.waitForQuiescence(5000);
      assert.ok(events.includes('reasoning'));
      assert.ok(events.includes('surface_preview'));
      assert.match(String(trace.read()), /Checking results/);
      assert.equal(String(out.read()), 'streamed answer\n');
      assert.equal(session.getSessionRecord().turns.filter(turn => turn.kind === 'surface').length, 1);
    } finally {
      session.dispose();
    }
  });

  await check('Text and preview streams preserve whitespace across interleaved thoughts', () => {
    const out = new PassThrough();
    const renderer = new TerminalRenderer(out, out);
    const meta = { epoch: 0, parentId: null, step: 1 };
    renderer.onStream({ ...meta, thoughtId: 'a', kind: 'text', delta: 'first ' });
    renderer.onStream({ ...meta, thoughtId: 'a', kind: 'surface_preview', delta: 'first ' });
    renderer.onStream({ ...meta, thoughtId: 'b', kind: 'text', delta: 'second' });
    const surface = (thoughtId: string, message: string) => renderer.onSurface({
      thoughtId,
      id: thoughtId,
      message,
      baseEpoch: 0,
      epoch: 0,
      urgency: 'final',
      tags: [],
      confidence: 1,
      supersedesPrevious: false,
      timestamp: 1,
    });
    surface('b', 'second');
    surface('a', 'first answer');
    assert.equal(String(out.read()), 'first \nsecond\nanswer\n');
    renderer.onStream({ ...meta, thoughtId: 'c', kind: 'text', delta: 'partial ' });
    surface('c', 'partial response');
    assert.equal(String(out.read()), 'partial response\n');
  });

  await check('Composer handles bracketed paste, burst newlines, editing and history', () => {
    const state = new ComposerState();
    state.startPaste();
    state.insert('first\r');
    state.insert('\nsecond\nthird');
    assert.equal(state.buffer, '');
    state.endPaste();
    assert.equal(state.submit(), 'first\nsecond\nthird');
    state.insert('a');
    state.lineBreak('\r', 100);
    state.lineBreak('\n', 101);
    state.insert('b');
    state.lineBreak('\r', 110);
    state.insert('c');
    assert.equal(state.waitingForEnter, false);
    assert.equal(state.submit(), 'a\nb\nc');
    state.insert('draft');
    state.historyUp();
    assert.equal(state.buffer, 'a\nb\nc');
    state.home();
    state.delete();
    state.insert('😀');
    state.left();
    state.right();
    state.backspace();
    assert.equal(state.buffer, 'a\nb\n');
    state.historyDown();
    assert.equal(state.buffer, 'draft');
    state.clear();
    state.insert('read @ex');
    state.applyCompletion(5, 8, '@example.ts');
    assert.equal(state.buffer, 'read @example.ts');
    assert.equal(state.cursor, 'read @example.ts'.length);
  });

  await check('Slash and file token completion', () => {
    assert.deepEqual(completeSlashCommand('/mo').map(spec => spec.name), ['/model', '/models', '/mode']);
    assert.deepEqual(completeSlashCommand('/pe').map(spec => spec.name), ['/permissions']);
    assert.equal(completeSlashCommand('/model x').length, 0);
    assert.equal(completeSlashCommand('hello').length, 0);
    assert.equal(ALLMIND_VERSION, '0.7.0');
    assert.equal(completeSlashCommand('/').length, 30);
    assert.deepEqual(completeSlashCommand('/at').map(c => c.name), ['/attach']);
    assert.deepEqual(completeSlashCommand('/pa').map(c => c.name), ['/paste']);
    assert.deepEqual(completeSlashCommand('/im').map(c => c.name), ['/import']);
    assert.deepEqual(completeSlashCommand('/de').map(spec => spec.name), ['/depth']);
    assert.deepEqual(completeSlashCommand('/ki').map(spec => spec.name), ['/kill']);
    assert.deepEqual(completeSlashCommand('/in').map(spec => spec.name), ['/inspect']);
    assert.deepEqual(completeSlashCommand('/ex').map(spec => spec.name), ['/export', '/exit']);
    assert.equal(extractAtMentionToken('mail user@example.org'), null);
    assert.deepEqual(extractAtMentionToken('@'), { start: 0, end: 1, query: '' });
    const input = 'see @src/fi now';
    const token = extractAtMentionToken(input, 9);
    assert.deepEqual(token, { start: 4, end: 11, query: 'src/' });
    assert.equal(applyCompletion(input, token!.start, token!.end, '@src/file.ts'), 'see @src/file.ts now');
  });

  await check('Shared slash commands and isolated provider setup', async () => {
    const out = new PassThrough();
    const session = await createAllmindSession({
      ...options,
      homeDir: path.join(temp, 'commands'),
      provider: offline,
    });
    let closed = false;
    const ctx = {
      session,
      studio: new Studio(),
      renderer: new TerminalRenderer(out, out),
      exit() {
        closed = true;
      },
    };
    try {
      assert.equal(await handleSlashCommand('hello', ctx), false);
      for (const line of [
        '/help', '/workspace', '/mode ask', '/provider set test openai-chat test-model https://example.invalid API_TEST',
        '/model other', '/effort high', '/rename Demo task', '/sessions', '/provider', '/status', '/board',
        '/diff', '/undo', '/verbose', '/quit',
      ]) {
        assert.ok(await handleSlashCommand(line, ctx));
      }
      assert.equal(session.policy.getMode(), 'ask');
      assert.equal(session.getActiveConfig().providerName, 'test');
      assert.equal(session.getActiveConfig().model, 'other');
      assert.equal(session.getActiveConfig().reasoningEffort, 'high');
      assert.match(String(out.read()), /Demo task/);
      assert.ok(closed);
    } finally {
      session.dispose();
    }
  });

  await check('Simulated TTY paste, approvals, cancellation and terminal cleanup', async () => {
    const input = Object.assign(new PassThrough(), {
      isRaw: false,
      setRawMode(raw: boolean) {
        this.isRaw = raw;
        return this;
      },
    });
    const output = Object.assign(new PassThrough(), { columns: 100, rows: 24 });
    let transcript = '';
    output.on('data', chunk => {
      transcript += chunk.toString();
    });
    const session = await createAllmindSession({
      ...options, provider: offline, apiKey: 'offline',
      readClipboard: async () => ({ kind: 'image', bytes: pngHeader(30), label: 'clip.png' }),
    });
    const tui = new AllmindTui(
      session,
      new TerminalRenderer(output, output),
      new Studio(),
      input as unknown as typeof process.stdin,
      output as unknown as typeof process.stdout,
    );
    const running = tui.run();
    try {
      assert.equal(input.isRaw, true);
      const dropped = path.join(temp, 'screen shot.png');
      await fs.writeFile(dropped, pngHeader());
      const waitForStaged = async (count: number) => {
        for (let i = 0; i < 100 && session.getStagedAssets().length < count; i++) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(session.getStagedAssets().length, count);
      };
      input.write('\x1bv');
      await waitForStaged(1);
      input.write(`\x1b[200~"${dropped}"\x1b[201~`);
      await waitForStaged(2);
      assert.equal(tui.composer.buffer, '');
      input.write('\r');
      for (let i = 0; i < 100 && session.getStagedAssets().length; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await session.engine.waitForQuiescence(5000);
      assert.equal(session.getSessionRecord().turns[0]?.text, 'Inspect the attached image(s).');
      assert.ok(transcript.includes('📎 clip.png'));
      session.reset();
      const droppedPdf = path.join(temp, 'user guide.pdf');
      await fs.writeFile(droppedPdf, pdf);
      input.write(`\x1b[200~"${droppedPdf}"\x1b[201~`);
      await waitForStaged(1);
      assert.equal(session.getStagedAssets()[0]?.asset.kind, 'file');
      assert.equal(tui.composer.buffer, '');
      await tui.send('');
      await session.engine.waitForQuiescence(5000);
      assert.equal(session.getSessionRecord().turns[0]?.text, 'Inspect the attached file(s).');
      session.reset();
      input.write('\x1b[200~alpha\r\nbeta\x1b[201~');
      assert.equal(tui.composer.buffer, 'alpha\nbeta');
      assert.equal(session.getSessionRecord().turns.length, 0);
      input.write('\x03');
      assert.equal(tui.composer.buffer, '');
      input.write('/wor\t');
      assert.equal(tui.composer.buffer, '/workspace ');
      const request = {
        kind: 'shell' as const, toolName: 'run_shell', summary: 'echo ok', command: 'echo ok', prefix: 'echo',
      };
      const first = session.approvals.requestApproval(request);
      const second = session.approvals.requestApproval(request);
      input.write('y');
      assert.equal(await first, 'allow_once');
      input.write('3');
      assert.equal(await second, 'deny');
      const stopped = session.approvals.requestApproval(request);
      input.write('/stop\r');
      assert.equal(await stopped, 'deny');
      const cancelled = session.approvals.requestApproval(request);
      input.write('\x03');
      assert.equal(await cancelled, 'deny');
      const controller = new AbortController();
      const pending = session.approvals.requestApproval(request, controller.signal);
      controller.abort();
      await assert.rejects(pending, /abort/i);
      assert.match(transcript, /Approve run_shell/);
      assert.ok(transcript.includes(`ALLMIND v${ALLMIND_VERSION}`));
      await session.submit('populate inspector');
      await session.engine.waitForQuiescence(5000);
      tui.composer.clear(); // Clear '/workspace ' from composer
      input.write('\x07'); // Ctrl+G opens Flux Inspector
      assert.equal(tui.inspector.open, true);
      assert.equal(tui.inspector.tab, 'topo');
      const inspectorApproval = session.approvals.requestApproval(request);
      assert.ok(transcript.includes('T1'));
      input.write('/stop\r');
      assert.equal(tui.inspector.tab, 'topo');
      assert.equal(await inspectorApproval, 'deny');
      input.write('\x1b[C'); // Right arrow -> node tab
      assert.equal(tui.inspector.tab, 'node');
      input.write('\x14'); // Ctrl+T -> stats tab
      assert.equal(tui.inspector.tab, 'stats');
      input.write('\x14'); // Ctrl+T again -> closes drawer
      assert.equal(tui.inspector.open, false);
    } finally {
      tui.exit();
      await running;
    }
    assert.equal(input.isRaw, false);
    assert.ok(transcript.includes('\x1b[?2004h'));
    assert.ok(transcript.includes('\x1b[?2004l'));
    assert.ok(session.engine.isDisposed());
  });

  await check('v0.3 telemetry and token formatters', () => {
    assert.equal(extractUsageFromPayload({ usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 40, completion_tokens: 20 } })?.cachedInputTokens, 40);
    assert.equal(extractUsageFromPayload({ response: { usage: { input_tokens: 80, input_tokens_details: { cached_tokens: 70 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 4 } } } })?.reasoningTokens, 4);
    const start = extractUsageFromPayload({ type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 2 } } });
    assert.equal(extractUsageFromPayload({ type: 'message_delta', usage: { output_tokens: 8 } }, start ?? undefined)?.inputTokens, 102);
    const deltaWithZeroInput = extractUsageFromPayload({ type: 'message_delta', usage: { input_tokens: 0, output_tokens: 25 } }, start ?? undefined);
    assert.equal(deltaWithZeroInput?.inputTokens, 102);
    assert.equal(deltaWithZeroInput?.cachedInputTokens, 90);
    assert.equal(deltaWithZeroInput?.outputTokens, 25);
    assert.equal(extractUsageFromPayload({ usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 80, thoughtsTokenCount: 5, candidatesTokenCount: 15 } })?.outputTokens, 20);
    const tracker = new TelemetryTracker({ contextWindowTokens: 512_000 });
    tracker.startTurn();
    const handle = tracker.beginCall({ model: 'test', estimatedInputTokens: 100 });
    handle.onDelta('text', 'hello');
    const metrics = handle.finish({ content: 'hello' }, { inputTokens: 100, cachedInputTokens: 99, outputTokens: 1, authoritative: true });
    assert.ok(metrics.ttftMs !== null && metrics.streamTokPerSec >= 0 && metrics.e2eTokPerSec >= 0);
    assert.match(formatTelemetryStrip(tracker.exportSnapshot()), /tok\/s/);
    const card = formatTelemetryCard(tracker.exportSnapshot());
    for (const label of ['\u672c\u8f6e\u6700\u65b0\u8c03\u7528', '\u751f\u6210\u901f\u5ea6', '\u54cd\u5e94\u8017\u65f6', '\u5f53\u524d\u4e0a\u4e0b\u6587', '\u672c\u6b65\u8f93\u51fa\u91cf', '\u5f53\u524d\u4f1a\u8bdd\u7d2f\u8ba1', '\u7d2f\u8ba1\u8f93\u5165\u91cf', '\u7d2f\u8ba1\u8f93\u51fa\u91cf']) assert.ok(card.includes(label));
  });

  await check('picker, wizard, and Markdown rendering', () => {
    const picker = new SelectPicker('Mode', [{ value: 'a', label: 'A' }, { value: 'b', label: 'B', active: true }]);
    assert.equal(picker.current()?.value, 'b');
    picker.moveUp();
    assert.equal(picker.current()?.value, 'a');
    const wizard = new StepWizard('Test', [{ key: 'x', label: 'X' }]);
    assert.equal(wizard.submit('ok')?.x, 'ok');
    const cancelled = new StepWizard('Test', [{ key: 'x', label: 'X' }]);
    cancelled.cancel();
    assert.equal(cancelled.submit('x'), null);
    const markdown = renderMarkdown('# Head\n**bold** `code`\n```ts\nlet x = 1;\n```', false);
    assert.match(markdown, /Head/);
    assert.match(markdown, /bold code/);
    assert.match(markdown, /│ let x = 1;/);
    assert.ok(!markdown.includes('\x1b['));
    assert.match(formatLogoBanner(40, false), /ALLMIND/);
    assert.equal(formatLogoBanner(68, false).split('\n').length, 2);
  });

  await check('CLI argument parsing', () => {
    for (const command of ['import', 'inspect']) {
      const parsed = parseCliArgs([command, 'test.zip', '--json']);
      assert.equal(parsed.command, command);
      assert.equal(parsed.archivePath, 'test.zip');
      assert.equal(parsed.json, true);
      assert.throws(() => parseCliArgs([command, 'a', 'b']), /Unexpected argument/);
    }
    for (const tab of ['topo', 'node', 'board', 'stats']) {
      assert.equal(parseCliArgs(['inspect', '--tab', tab, 'test.zip']).inspectTab, tab);
    }
    assert.throws(() => parseCliArgs(['inspect', 'test.zip', '--tab', 'bad']), /Invalid --tab/);
    assert.throws(() => parseCliArgs(['inspect', '-p', 'test.zip']), /Unexpected argument/);
    assert.equal(parseCliArgs(['exec', 'run']).mode, 'workspace-write');
    assert.equal(parseCliArgs(['-p', 'run', '--mode', 'ask']).mode, 'ask');
    assert.equal(parseCliArgs(['-c']).continueLatest, true);
    assert.equal(parseCliArgs(['-r']).resumeSessionId, true);
    assert.equal(parseCliArgs(['--resume', 'abc']).resumeSessionId, 'abc');
    const args = parseCliArgs([
      '--provider', 'test', '--protocol', 'gemini', '--effort', 'xhigh', '--mode', 'workspace-write',
      '--studio', '4500', '--json',
    ]);
    assert.equal(args.providerName, 'test');
    assert.equal(args.protocol, 'gemini');
    assert.equal(args.effort, 'xhigh');
    assert.equal(args.mode, 'workspace-write');
    assert.equal(args.studioPort, 4500);
    assert.equal(args.json, true);
    assert.throws(() => parseCliArgs(['--mode', 'bad']));
    assert.throws(() => parseCliArgs(['--protocol', 'bad']));
    assert.throws(() => parseCliArgs(['--effort', 'bad effort']));
    assert.equal(parseCliArgs(['--effort', 'max']).effort, 'max');
    assert.equal(parseCliArgs(['--effort', 'ultra']).effort, 'ultra');
    assert.equal(parseCliArgs([]).command, 'repl');
    assert.equal(parseCliArgs(['exec', 'do']).prompt, 'do');
    assert.equal(parseCliArgs(['-p', 'do']).command, 'exec');
    assert.equal(parseCliArgs(['--cwd', 'x']).cwd, 'x');
    assert.equal(parseCliArgs(['--mode', 'read-only']).mode, 'read-only');
    assert.equal(parseCliArgs(['--mode', 'plan']).mode, 'read-only');
    assert.equal(parseCliArgs(['--mode', 'auto-edit']).mode, 'workspace-write');
    assert.equal(parseCliArgs(['--mode', 'full-auto']).mode, 'full-access');
    assert.equal(parseCliArgs(['--mode', 'full-access']).mode, 'full-access');
    assert.equal(parseCliArgs(['--studio']).studioPort, 4399);
    assert.equal(parseCliArgs(['--json']).json, true);
    assert.equal(parseCliArgs(['--help']).command, 'help');
    assert.equal(parseCliArgs(['--version']).command, 'version');
    assert.equal(parseCliArgs(['--effort', 'off']).effort, 'off');
    assert.equal(parseCliArgs(['--depth', 'standard']).depth, 'standard');
    assert.equal(parseCliArgs(['--depth', '150']).depth, 150);
    assert.equal(parseCliArgs(['--depth', 'unlimited']).depth, 'unlimited');
    assert.throws(() => parseCliArgs(['--depth', '5']));
    const exp = parseCliArgs(['export', 'sess-1', '-o', 'out.zip', '--cwd', 'x']);
    assert.equal(exp.command, 'export');
    assert.equal(exp.exportSessionId, 'sess-1');
    assert.equal(exp.outputPath, 'out.zip');
    assert.equal(exp.cwd, 'x');
  });

  await check('Codex-style off-default reasoning_effort and empty-config auto model discovery', async () => {
    const effortHome = path.join(temp, 'effort-models');
    const store = new ConfigStore({ homeDir: effortHome });
    assert.equal(store.resolveActiveProvider().reasoningEffort, undefined);
    store.ensureConfigFile();
    const toml = await fs.readFile(store.getConfigPath(), 'utf8');
    assert.match(toml, /\[providers\.openai\]/);
    assert.match(toml, /\[providers\.deepseek\]/);
    await fs.writeFile(
      store.getConfigPath(),
      [
        'default_provider = "openai"',
        'default_model = "gpt-5.2"',
        'default_reasoning_effort = "high"',
        '',
        '[providers.openai]',
        'protocol = "openai-responses"',
        'base_url = "https://api.example.invalid"',
        'api_key = "sk-test"',
        '',
        '[providers.curated]',
        'protocol = "openai-chat"',
        'base_url = "https://curated.invalid/v1"',
        'api_key = "sk-curated"',
        'default_model = "curated-a"',
        'models = ["curated-a", "curated-b"]',
        'reasoning_effort = "off"',
      ].join('\n') + '\n',
      'utf8',
    );
    const resolvedDefault = store.resolveActiveProvider();
    assert.equal(resolvedDefault.model, 'gpt-5.2');
    assert.equal(resolvedDefault.reasoningEffort, 'high');
    assert.equal(store.resolveActiveProvider({ providerName: 'curated' }).reasoningEffort, undefined);

    const prevFetch = globalThis.fetch;
    const calledUrls: string[] = [];
    const sentBodies: Record<string, unknown>[] = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      calledUrls.push(target);
      if (init?.method === 'POST' && typeof init.body === 'string') {
        sentBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] });
      }
      if (target === 'https://api.example.invalid/models') {
        return new Response('not found', { status: 404 });
      }
      if (target === 'https://api.example.invalid/v1/models') {
        return Response.json({
          data: [
            { id: 'text-embedding-3-large' },
            { id: 'gpt-5-codex', context_length: 400_000 },
            { id: 'gpt-5.2' },
          ],
        });
      }
      if (target.includes('anthropic.invalid/v1/models')) {
        return Response.json({ data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }] });
      }
      if (target.includes('gemini.invalid/v1beta/models?pageSize=100')) {
        return Response.json({
          models: [
            { name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] },
            { name: 'models/gemini-2.5-pro', inputTokenLimit: 1_048_576, supportedGenerationMethods: ['generateContent'] },
          ],
        });
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    try {
      const session = await createAllmindSession({ homeDir: effortHome, workspaceRoot: root });
      try {
        // Empty models in [providers.openai] triggers automatic remote fetch (with /v1/models 404 retry)
        const remote = await session.getModelOptions();
        assert.equal(remote.source, 'remote');
        assert.ok(remote.models.some(m => m.id === 'gpt-5-codex'));
        assert.ok(!remote.models.some(m => m.id === 'text-embedding-3-large'));
        session.setModel('gpt-5-codex');
        assert.equal(session.getActiveConfig().contextWindowTokens, 400_000);

        // /effort off omits reasoning from outgoing request body
        session.setReasoningEffort('off');
        assert.equal(session.getActiveConfig().reasoningEffort, undefined);
        const router = new MutableLLMProvider(session.getActiveConfig(), 'sys');
        await router.inferStep({
          packet: { parentId: null } as LLMInferInput['packet'],
          step: 1,
          maxSteps: 1,
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
        });
        assert.equal('reasoning' in (sentBodies.at(-1) ?? {}), false);

        // Curated provider with explicit models skips remote fetch unless forceRemote is true
        const beforeCurated = calledUrls.length;
        session.setProvider('curated');
        const curated = await session.getModelOptions();
        assert.equal(curated.source, 'config');
        assert.deepEqual(curated.models.map(m => m.id), ['curated-a', 'curated-b']);
        assert.equal(calledUrls.length, beforeCurated);
      } finally {
        session.dispose();
      }

      const anthropicModels = await fetchProviderModels({ protocol: 'anthropic', baseUrl: 'https://anthropic.invalid', apiKey: 'sk-ant' });
      assert.deepEqual(anthropicModels.map(m => m.id), ['claude-sonnet-4-5']);

      const geminiModels = await fetchProviderModels({ protocol: 'gemini', baseUrl: 'https://gemini.invalid/v1beta', apiKey: 'AIza' });
      assert.equal(geminiModels.length, 1);
      assert.equal(geminiModels[0]?.id, 'gemini-2.5-pro');
      assert.equal(geminiModels[0]?.contextWindowTokens, 1_048_576);
    } finally {
      globalThis.fetch = prevFetch;
    }

    // Searchable SelectPicker type-to-filter + live setOptions hydration
    const searchable = new SelectPicker('Model', [{ value: 'gpt-5', label: 'gpt-5' }, { value: '__custom__', label: '+ custom' }], undefined, true);
    searchable.setOptions([{ value: 'gpt-5-codex', label: 'gpt-5-codex' }, { value: 'deepseek-chat', label: 'deepseek-chat' }, { value: '__custom__', label: '+ custom' }], 'Model (2)');
    searchable.typeChar('deep');
    assert.equal(searchable.current()?.value, 'deepseek-chat');
    searchable.backspace();
    assert.equal(searchable.getQuery(), 'dee');
    searchable.clearQuery();
    assert.equal(searchable.filteredOptions().length, 3);

    // Misplaced sk-... written into api_key_env falls back cleanly to apiKey
    store.upsertProvider({ name: 'misplaced', protocol: 'openai-chat', baseUrl: 'https://m.invalid/v1', defaultModel: 'm', apiKeyEnv: 'sk-misplaced-key' });
    assert.equal(store.resolveActiveProvider({ providerName: 'misplaced' }).apiKey, 'sk-misplaced-key');
    assert.equal(store.resolveActiveProvider({ providerName: 'misplaced' }).hasApiKey, true);
  });

  await check('/permissions, custom/max /effort picker, and persistent provider memory across sessions', async () => {
    const persistHome = path.join(temp, 'persist-selection');
    const modePicker = buildModePicker('workspace-write');
    assert.deepEqual(
      modePicker.options.map(o => o.value),
      ['read-only', 'ask', 'workspace-write', 'full-access'],
    );
    assert.equal(modePicker.current()?.value, 'workspace-write');
    const effortPicker = buildEffortPicker();
    assert.deepEqual(
      effortPicker.options.map(o => o.value),
      ['off', 'low', 'medium', 'high', 'xhigh', 'max', '__custom_effort__'],
    );
    const customPicker = buildEffortPicker('ultra');
    assert.equal(customPicker.current()?.value, 'ultra');

    const s1 = await createAllmindSession({ homeDir: persistHome, workspaceRoot: root, provider: offline });
    try {
      const out = new PassThrough();
      const ctx = { session: s1, renderer: new TerminalRenderer(out, out, false, false, false), studio: new Studio(), exit() {} };
      await handleSlashCommand('/permissions full-access', ctx);
      assert.equal(s1.policy.getMode(), 'full-access');
      assert.equal(s1.policy.isAllowOutsideWorkspace(), true);
      await handleSlashCommand('/permission ask', ctx);
      assert.equal(s1.policy.getMode(), 'ask');
      s1.setProvider('deepseek');
      s1.setModel('deepseek-reasoner');
      s1.setReasoningEffort('max');
    } finally {
      s1.dispose();
    }

    // Legacy session JSON with "mode": "auto-edit" normalizes cleanly on load
    const sessionStore = new SessionStore({ homeDir: persistHome });
    const legacyRecord = sessionStore.createSession({
      workspaceRoot: root,
      provider: 'openai',
      protocol: 'openai-responses',
      model: 'gpt-5-codex',
      mode: 'auto-edit' as unknown as 'workspace-write',
    });
    sessionStore.saveSession(legacyRecord);
    assert.equal(sessionStore.loadSession(root, legacyRecord.id)?.mode, 'workspace-write');

    // Brand-new session (no resume!) remembers last selected provider, model, effort, and permission mode
    const s2 = await createAllmindSession({ homeDir: persistHome, workspaceRoot: root, provider: offline });
    try {
      assert.equal(s2.getActiveConfig().providerName, 'deepseek');
      assert.equal(s2.getActiveConfig().model, 'deepseek-reasoner');
      assert.equal(s2.getActiveConfig().reasoningEffort, 'max');
      assert.equal(s2.policy.getMode(), 'ask');
    } finally {
      s2.dispose();
    }
  });

  await check('Read cache hits, disk mutations, undo and permission changes within one relay chain', async () => {
    const file = 'cached.txt';
    await fs.writeFile(path.join(root, file), 'before-edit');
    await fs.writeFile(path.join(outside, 'secret.txt'), 'private-value');
    const read = tool('read_file', { path: file });
    const secret = tool('read_file', { path: '../outside/secret.txt' });
    const calls = [
      read, read,
      tool('edit_file', { path: file, oldText: 'before-edit', newText: 'after-edit' }), read,
      tool('write_file', { path: file, content: 'after-write', overwrite: true }), read,
      tool('run_shell', { command: process.platform === 'win32'
        ? "[IO.File]::WriteAllText((Join-Path $PWD 'cached.txt'), 'after-shell')"
        : 'echo after-shell > cached.txt' }), read,
      read, secret, secret,
    ];
    const reads: string[] = [];
    const versions: number[] = [];
    const dedups: unknown[] = [];
    let rendered = '';
    const renderer = new TerminalRenderer();
    renderer.setSink(chunk => { rendered += chunk; });
    let index = 0;
    const provider = scriptedProvider(async ({ packet }) => {
      const completed = packet.incomingRelay?.completedTools[0];
      if (completed?.toolName === 'read_file') {
        const entry = session.engine.exportBlackboard().entries.find(e => e.id === completed.boardEntryId);
        reads.push(entry?.content ?? '');
      }
      if (index === 8) await session.undo();
      if (index === 10) session.setMode('workspace-write');
      versions.push(session.workspace.mutationVersion);
      const next = calls[index++] ?? tool('surface', { message: 'cache checked', urgency: 'final' });
      return { content: '', toolCalls: [next] };
    });
    const session = await createAllmindSession({
      workspaceRoot: root, homeDir: path.join(temp, 'cache'), provider, mode: 'full-access',
      toolDedupTtlMs: 60_000,
      onTrace(event) {
        if (event.type === 'TOOL_DEDUP') dedups.push(event.data?.kind);
        renderer.onTrace(event);
      },
    });
    try {
      await session.submit('read and mutate');
      await session.engine.waitForQuiescence(10000);
      assert.deepEqual(dedups, ['dedup_cache']);
      assert.match(rendered, /\(cached\)/);
      assert.equal(session.getGraphSnapshot().nodes.T2?.tools[0]?.dedupMode, 'cache_hit');
      assert.deepEqual(versions.slice(0, 11).map(v => v - versions[0]!), [0, 0, 0, 1, 1, 2, 2, 3, 4, 4, 5]);
      const expected = ['before-edit', 'before-edit', 'after-edit', 'after-write', 'after-shell',
        'after-edit', 'private-value', 'outside workspace'];
      assert.equal(reads.length, expected.length);
      expected.forEach((value, i) => assert.ok(reads[i]?.includes(value), JSON.stringify(reads)));
      assert.doesNotMatch(reads.at(-1)!, /private-value/);
    } finally {
      session.dispose();
    }
  });

  await check('ZIP reader rejects traversal in both local and central entry names', () => {
    const bytes = createZipArchive([{ path: 'xx/escape.txt', data: 'unsafe' }]);
    const invalid = Buffer.from(bytes.toString('latin1').replaceAll('xx/escape.txt', '../escape.txt'), 'latin1');
    assert.throws(() => readZipArchive(invalid), /path|unsafe|invalid/i);
  });

  await check('Native provider selection, probe relays, telemetry and constrained thoughts', async () => {
    const previous = globalThis.fetch;
    const requests: Array<{ model: string; max_tokens: number; tools: Array<{ function: { name: string } }> }> = [];
    const starts = new Map<string, unknown>();
    const resolved: string[] = [];
    let childRole: string | undefined = 'probe';
    const session = await createAllmindSession({
      workspaceRoot: root, homeDir: path.join(temp, 'routing'), protocol: 'openai-chat',
      apiKey: 'offline', stream: false, model: 'main', probeModel: 'probe', maxConcurrency: 1,
      resolveProvider(packet) { resolved.push(packet.id); return undefined; },
      onTrace(event) {
        if (event.type === 'THOUGHT_START') starts.set(event.thoughtId!, event.data?.provider);
      },
    });
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      const call = (name: string, args: object) => ({
        id: 'call-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) },
      });
      const first = requests.filter(request => request.model === body.model).length === 1;
      const tool_calls = body.max_tokens === 256
        ? [call('surface', { message: 'forbidden', urgency: 'final' }), call('write_file', { path: 'forbidden.txt', content: 'no' })]
        : first && body.model === 'main'
          ? [call('spawn', { focusPrompt: 'probe files', role: childRole }), call('list_dir', { path: '.' })]
          : first ? [call('read_file', { path: 'example.ts' })]
          : body.model === 'main' ? [call('surface', { message: 'done', urgency: 'final' })] : [];
      return Response.json({ choices: [{ message: { content: '', tool_calls } }] });
    };
    try {
      await session.submit('route two branches');
      await session.engine.waitForQuiescence(5000);
      const graph = session.getGraphSnapshot();
      const nodes = Object.values(graph.nodes);
      assert.equal(nodes.length, 4, JSON.stringify([...starts]));
      assert.equal(graph.nodes.T1?.parentId, null);
      assert.ok(nodes.some(n => n.relayFromThoughtId === 'T1' && n.parentId === 'T1'));
      assert.ok(nodes.some(n => n.role === 'probe' && n.originKind === 'spawn'));
      assert.ok(nodes.some(n => n.role === 'probe' && n.originKind === 'tool_relay'));
      const prefix = session.getActiveConfig().providerName + '/';
      for (const node of nodes) {
        const model = node.role === 'probe' ? 'probe' : 'main';
        assert.ok(resolved.includes(node.id));
        assert.equal(starts.get(node.id), prefix + model);
        assert.equal(node.provider, prefix + model);
        assert.equal(node.steps[0]?.model, model);
      }
      const constraints = { allowSurface: false, allowedTools: ['read_file'], maxTokens: 256 };
      const packet = session.engine.spawnThought({ focusPrompt: 'bounded', role: 'probe', constraints });
      assert.ok(packet);
      await session.engine.waitForQuiescence(5000);
      const request = requests.find(r => r.max_tokens === 256);
      assert.equal(request?.model, 'probe');
      const names = request.tools.map(t => t.function.name);
      assert.ok(names.includes('read_file') && !names.includes('surface') && !names.includes('write_file'));
      const archive = session.engine.exportSession();
      assert.ok(archive.disallowedSurfaces?.some(s => s.thoughtId === packet.id));
      assert.ok(!archive.surfaces.passed.some(s => s.message === 'forbidden'));
      await assert.rejects(fs.stat(path.join(root, 'forbidden.txt')), /ENOENT/);
      const updated = session.getGraphSnapshot();
      assert.deepEqual(updated.nodes[packet.id]?.constraints, constraints);
      assert.equal(session.getTelemetry().lastCall?.model, 'probe');
      const state = new FluxInspectorState();
      state.openTab('node');
      state.selectedNodeId = packet.id;
      const { text } = renderInspectorDrawer({
        state, graph: updated, snapshot: session.getEngineSnapshot(), telemetry: session.getTelemetry(),
        width: 150, maxRows: 14, useColor: false,
      });
      for (const part of ['Provider: ' + prefix + 'probe', 'no-surface', 'tools:[read_file]', 'maxTok:256']) {
        assert.ok(text.includes(part), text);
      }
      const zip = await session.exportSession('routing.zip');
      const restored = decodeSessionZipBuffer(await fs.readFile(zip.zipPath)).record.graph!.nodes[packet.id]!;
      assert.deepEqual(restored.constraints, constraints);
      assert.equal(restored.provider, prefix + 'probe');

      // A spawned child without an explicit role also keeps its model on relay.
      session.reset();
      requests.length = 0;
      childRole = undefined;
      await session.submit('route an unlabelled child');
      await session.engine.waitForQuiescence(5000);
      const branches = Object.values(session.getGraphSnapshot().nodes);
      const child = branches.find(n => n.originKind === 'spawn');
      assert.ok(child && !child.role);
      assert.equal(child.provider, prefix + 'probe');
      assert.equal(branches.find(n => n.relayFromThoughtId === child.id)?.provider, prefix + 'probe');
    } finally {
      globalThis.fetch = previous;
      session.dispose();
    }
  });

  await check('Resume and /depth preserve T1 through T3, dispatch counters and surfaces', async () => {
    const homeDir = path.join(temp, 'continuity');
    const provider = scriptedProvider(async ({ packet }) => ({
      content: '',
      toolCalls: [packet.id === 'T1' || packet.id === 'T2' || !packet.incomingRelay
        ? tool('list_dir', { path: '.' })
        : tool('surface', { message: 'answer ' + packet.id, urgency: 'final' })],
    }));
    const session = await createAllmindSession({ homeDir, workspaceRoot: root, provider });
    try {
      await session.submit('start');
      await session.engine.waitForQuiescence(5000);
      const saved = session.saveSession();
      const original = JSON.parse(JSON.stringify(saved.graph!.nodes.T1));
      assert.deepEqual(saved.graph?.nodeOrder, ['T1', 'T2', 'T3']);
      const rootId = session.engine.getStatus().rootIntentId;
      const out = new PassThrough();
      const ctx = { session, renderer: new TerminalRenderer(out, out), studio: new Studio(), exit() {} };
      for (const [i, action] of ['resume', 'depth'].entries()) {
        if (!i) assert.ok(session.resumeSession(saved.id));
        else await handleSlashCommand('/depth standard', ctx);
        const restored = session.engine.exportSession();
        assert.equal(restored.session.rootIntentId, rootId);
        assert.equal(restored.counters?.thoughtSeq, 3 + i * 2);
        assert.equal(restored.counters?.dispatchSeq, 2 + i);
        assert.equal(restored.surfaces.passed.length, 1 + i);
        assert.equal((await session.submit('continue after ' + action)).kind, 'injected');
        await session.engine.waitForQuiescence(5000);
        const graph = session.getGraphSnapshot();
        assert.equal(graph.nodeOrder[3 + i * 2], 'T' + (4 + i * 2));
        assert.deepEqual(JSON.parse(JSON.stringify(graph.nodes.T1)), original);
      }
    } finally {
      session.dispose();
    }
  });

  await check('ALLMIND and Flux Studio ZIP round trips, duplicate IDs, offline tabs and follow-up', async () => {
    const homeDir = path.join(temp, 'round-trip');
    const provider = scriptedProvider(async ({ packet }) => ({
      content: 'step ' + packet.id,
      toolCalls: packet.id === 'T1' ? [
        tool('write_board', { entryType: 'fact', content: 'temporary fact' }),
        tool('write_file', { path: 'round-trip.txt', content: 'zip data' }),
      ] : [tool('surface', { message: 'answer ' + packet.id, urgency: 'final' })],
    }));
    const opts = { homeDir, workspaceRoot: root, provider };
    const source = await createAllmindSession(opts);
    const target = await createAllmindSession(opts);
    const output = new PassThrough();
    let log = '';
    output.on('data', chunk => { log += chunk.toString(); });
    const ctx = { session: target, renderer: new TerminalRenderer(output, output), studio: new Studio(), exit() {} };
    try {
      await source.submit('make a diff');
      await source.engine.waitForQuiescence(5000);
      const fact = source.engine.exportBlackboard().entries.find(e => e.type === 'fact')!;
      assert.ok(source.supersedeBlackboardEntry(fact.id).ok);
      const zip = await source.exportSession('with spaces.zip');
      const original = JSON.parse(JSON.stringify(source.getSessionRecord()));
      const decoded = decodeSessionZipBuffer(await fs.readFile(zip.zipPath));
      assert.equal(decoded.format, 'allmind-session-archive');
      assert.deepEqual(decoded.record.turns, original.turns);
      assert.deepEqual(decoded.record.blackboard, original.blackboard);
      assert.deepEqual(decoded.record.telemetry, original.telemetry);
      assert.deepEqual(decoded.record.graph?.nodeOrder, ['T1', 'T2']);
      assert.deepEqual(decoded.record.graph?.boardEvents, original.graph.boardEvents);
      for (const node of Object.values(decoded.record.graph!.nodes)) {
        const id = node.id;
        assert.ok(node.messagesSnapshot?.length && node.steps.length);
        assert.deepEqual(node.messagesSnapshot, original.graph.nodes[id].messagesSnapshot);
        assert.deepEqual(node.steps, original.graph.nodes[id].steps);
        assert.deepEqual(node.tools, original.graph.nodes[id].tools);
        assert.deepEqual(node.surfaces, original.graph.nodes[id].surfaces);
      }
      assert.ok(decoded.record.graph?.nodes.T1?.tools.length);
      await handleSlashCommand('/import with spaces.zip', ctx);
      const imported = target.getSessionRecord();
      assert.ok(log.includes(decoded.format), log);
      assert.match(imported.id, new RegExp('^' + original.id + '-[a-f0-9]{4}$'));
      assert.equal(target.engine.exportSession().session.id, imported.id);
      assert.deepEqual(target.getRecentDiffs(), source.getRecentDiffs());
      assert.equal(target.getRecentDiffs().length, 1);
      assert.deepEqual(imported.turns, original.turns);
      assert.deepEqual(JSON.parse(JSON.stringify(target.engine.exportBlackboard())), original.blackboard);
      assert.ok(imported.blackboard.supersededIds.includes(fact.id));
      assert.deepEqual(JSON.parse(JSON.stringify(target.getTelemetry())), original.telemetry);
      assert.deepEqual(target.getGraphSnapshot().nodes.T1?.steps, original.graph.nodes.T1.steps);
      assert.equal((await target.submit('continue after import')).kind, 'injected');
      await target.engine.waitForQuiescence(5000);
      assert.equal(target.getGraphSnapshot().nodeOrder[zip.nodeCount], 'T' + (zip.nodeCount + 1));
      assert.deepEqual(new SessionStore(opts).loadSession(root, original.id), original);

      const native = source.engine.exportSession({ id: 'studio-native', title: 'Native' });
      const bytes = encodeSessionArchiveZip(native);
      const file = path.join(temp, 'studio.zip');
      await fs.writeFile(file, bytes);
      const studio = decodeSessionZipBuffer(bytes);
      assert.equal(studio.format, 'flux-mind-session-archive');
      for (const [tab, pattern] of [
        ['topo', /T1/], ['node', /Node T/], ['board', /Blackboard/], ['stats', /能量账本/],
      ] as const) {
        assert.match(renderOfflineArchiveInspection(studio, { tab, width: 110, maxRows: 20 }), pattern);
      }
      await handleSlashCommand('/import ' + file, ctx);
      assert.ok(log.includes(studio.format), log);
      assert.equal(target.getSessionRecord().id, 'studio-native');
      assert.equal(target.getTelemetry().generationCount, 0);
      assert.deepEqual(target.getGraphSnapshot().nodeOrder, ['T1', 'T2']);
      assert.equal(target.getGraphSnapshot().nodes.T2?.relayFromThoughtId, 'T1');
      assert.deepEqual(target.getSessionRecord().turns.map(t => t.text), ['make a diff', 'answer T2']);
      assert.deepEqual(JSON.parse(JSON.stringify(target.engine.exportBlackboard())), original.blackboard);
      // CLI imports have no active provider and use the archive's fallback name.
      assert.equal(studio.record.provider, 'flux-mind');
      new SessionStore(opts).saveSession({ ...studio.record, workspaceRoot: root, id: 'cli-native' });
      const resumed = await createAllmindSession({ ...opts, resumeSessionId: 'cli-native' });
      try {
        assert.equal(resumed.getActiveConfig().providerName, source.getActiveConfig().providerName);
        assert.equal(resumed.engine.exportSession().counters?.thoughtSeq, 2);
      } finally {
        resumed.dispose();
      }
    } finally {
      target.dispose();
      source.dispose();
    }
  });

  await check('Flux Inspector 4-tab drawer, manual blackboard surgery, /depth, /kill, and per-node .jsonl ZIP session export', async () => {
    const exportHome = path.join(temp, 'inspector-export');
    const multiNodeProvider = scriptedProvider(async (input) => {
      if (input.packet.parentId === null) {
        return {
          content: 'Spawning worker and listing workspace.',
          toolCalls: [
            tool('write_board', { entryType: 'fact', content: 'Initial workspace architecture note', tags: ['arch'] }),
            tool('spawn', { focusPrompt: 'Inspect workspace files in child thought', role: 'probe', priority: 'low' }),
            tool('list_dir', { path: '.', onResultFocus: 'Summarize directory listing' }),
          ],
        };
      }
      if (input.packet.role === 'probe') {
        return {
          content: '',
          toolCalls: [
            tool('write_board', { entryType: 'fact', content: 'Child probe verified src directory', tags: ['probe'] }),
          ],
        };
      }
      if (input.packet.incomingRelay) {
        return {
          content: '',
          toolCalls: [
            tool('surface', { message: 'Multi-node v3 inspection complete.', urgency: 'final' }),
          ],
        };
      }
      return { content: '', toolCalls: [] };
    });

    const session = await createAllmindSession({
      homeDir: exportHome,
      workspaceRoot: root,
      provider: multiNodeProvider,
    });
    try {
      await session.submit('Analyze project topology');
      await session.engine.waitForQuiescence(5000);

      const graph = session.getGraphSnapshot();
      assert.ok(graph.nodeOrder.length >= 3, `Expected >=3 v3 thought nodes (root, probe, relay), got ${graph.nodeOrder.length}`);
      const nodes = graph.nodeOrder.map(id => graph.nodes[id]!);
      const rootNode = nodes.find(n => n.originKind === 'root');
      const probeNode = nodes.find(n => n.role === 'probe');
      const relayNode = nodes.find(n => n.originKind === 'tool_relay');
      assert.ok(rootNode, 'Expected root thought node');
      assert.ok(probeNode && probeNode.priority === 'low', 'Expected low-priority spawned probe node');
      assert.ok(relayNode && relayNode.relayFromThoughtId === rootNode.id, 'Expected async tool_relay successor node');
      assert.ok(rootNode.tools.some(t => t.toolName === 'list_dir'));

      const snapshot = session.getEngineSnapshot();
      const pulse = formatEnginePulseStrip(snapshot, graph, session.getDepth());
      assert.match(pulse, /Nodes 0\/\d+/);
      assert.match(pulse, /Board \d+/);

      const inspector = new FluxInspectorState();
      for (const tab of ['topo', 'node', 'board', 'stats'] as const) {
        inspector.openTab(tab);
        const rendered = renderInspectorDrawer({
          state: inspector,
          snapshot,
          graph,
          telemetry: session.getTelemetry(),
          depth: session.getDepth(),
          width: 90,
          maxRows: 12,
          useColor: false,
        });
        const lines = rendered.text.split('\n');
        assert.ok(lines.length <= 12, `Tab ${tab} exceeded maxRows: ${lines.length}`);
        if (tab === 'topo') {
          assert.ok(rendered.text.includes(rootNode.id));
          assert.match(rendered.text, /│\s+└─ /);
        }
        if (tab === 'node') assert.match(rendered.text, /Node /);
        if (tab === 'board') {
          assert.ok(rendered.selectedBoardEntryId);
          assert.match(rendered.text, /Blackboard/);
        }
        if (tab === 'stats') assert.match(rendered.text, /能量账本/);
      }

      // Manual blackboard surgery via /board supersede
      const factEntry = snapshot.blackboard.activeEntries.find(e => e.type === 'fact');
      assert.ok(factEntry, 'Expected active fact entry on blackboard');
      const out = new PassThrough();
      const ctx = { session, renderer: new TerminalRenderer(out, out, false, false, false), studio: new Studio(), exit() {} };
      await handleSlashCommand(`/board supersede ${factEntry.id} stale_note`, ctx);
      assert.ok(session.getEngineSnapshot().blackboard.supersededIds.includes(factEntry.id));

      // Export session as zero-dependency per-node .jsonl ZIP archive via /export
      const zipTarget = path.join(temp, 'exported-session.zip');
      await handleSlashCommand(`/export ${zipTarget}`, ctx);
      const zipBytes = await fs.readFile(zipTarget);
      const entries = readZipArchive(zipBytes);
      assert.ok(entries.has('manifest.json'));
      assert.ok(entries.has('main.jsonl'));
      assert.ok(entries.has('blackboard.jsonl'));

      const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf8'));
      assert.equal(manifest.format, 'allmind-session-archive');
      assert.equal(manifest.topology.totalNodes, graph.nodeOrder.length);
      assert.ok(manifest.topology.nodes.some((n: { originKind?: string }) => n.originKind === 'tool_relay'));

      const mainLines = entries.get('main.jsonl')!.toString('utf8').trim().split('\n').map(l => JSON.parse(l));
      assert.equal(mainLines[0].type, 'session_header');
      assert.ok(mainLines.some((l: { type: string }) => l.type === 'user'));
      assert.ok(mainLines.some((l: { type: string }) => l.type === 'surface'));

      const boardLines = entries.get('blackboard.jsonl')!.toString('utf8').trim().split('\n').map(l => JSON.parse(l));
      assert.ok(boardLines.some((l: { type: string; action?: string }) => l.type === 'board_event' && l.action === 'supersede'));
      assert.ok(boardLines.some((l: { type: string; id?: string; superseded?: boolean }) => l.type === 'board_entry' && l.id === factEntry.id && l.superseded === true));

      for (const nodeRef of manifest.topology.nodes as Array<{ id: string; file: string }>) {
        assert.ok(entries.has(nodeRef.file), `Missing node file ${nodeRef.file} in ZIP`);
        const nodeLines = entries.get(nodeRef.file)!.toString('utf8').trim().split('\n').map(l => JSON.parse(l));
        assert.equal(nodeLines[0].type, 'node_meta');
        assert.equal(nodeLines[0].id, nodeRef.id);
        assert.ok(nodeLines.some((l: { type: string }) => l.type === 'step'));
        assert.ok(nodeLines.some((l: { type: string }) => l.type === 'transcript'));
      }

      // /depth finite per-turn budget + picker + finite EnergyLedger rendering
      const depthPicker = buildDepthPicker('standard');
      assert.equal(depthPicker.current()?.value, 'standard');
      await handleSlashCommand('/depth standard', ctx);
      assert.equal(session.getDepth(), 'standard');
      inspector.openTab('stats');
      const finiteCard = renderInspectorDrawer({
        state: inspector,
        snapshot: session.getEngineSnapshot(),
        graph: session.getGraphSnapshot(),
        telemetry: session.getTelemetry(),
        depth: session.getDepth(),
        width: 96,
        maxRows: 12,
        useColor: false,
      });
      assert.match(finiteCard.text, /单轮预算 standard\(100\)/);
    } finally {
      session.dispose();
    }

    // Verify /kill terminates an in-flight thought cleanly via engine.killThought
    let releaseBlocked!: () => void;
    let enteredBlocked!: () => void;
    const blockedGate = new Promise<void>(resolve => { releaseBlocked = resolve; });
    const blockedEntered = new Promise<void>(resolve => { enteredBlocked = resolve; });
    let blockedThoughtId = '';
    const killProvider = scriptedProvider(async (input) => {
      blockedThoughtId = input.packet.id;
      enteredBlocked();
      await blockedGate;
      return { content: 'never', toolCalls: [] };
    });
    const killSession = await createAllmindSession({ homeDir: exportHome, workspaceRoot: root, provider: killProvider });
    try {
      assert.equal(killSession.getDepth(), 'standard'); // Persisted from previous session!
      await killSession.submit('hang until killed');
      await blockedEntered;
      await assert.rejects(killSession.importSession('missing.zip'), /Use \/stop before importing/);
      const out = new PassThrough();
      const ctx = { session: killSession, renderer: new TerminalRenderer(out, out, false, false, false), studio: new Studio(), exit() {} };
      await handleSlashCommand(`/kill ${blockedThoughtId} test_cancel`, ctx);
      releaseBlocked();
      await killSession.engine.waitForQuiescence(5000);
      assert.equal(killSession.getGraphSnapshot().nodes[blockedThoughtId]?.status, 'killed');
    } finally {
      killSession.dispose();
    }
  });
  await check('Image headers, dropped paths, size checks and content addressing', async () => {
    const png = pngHeader();
    assert.deepEqual(inspectImageBuffer(png), { mimeType: 'image/png', ext: 'png', width: 32, height: 16 });
    const gif = Buffer.from('47494638396120001000', 'hex');
    assert.deepEqual(inspectImageBuffer(gif), { mimeType: 'image/gif', ext: 'gif', width: 32, height: 16 });
    for (const marker of ['c0', 'c1', 'c2']) {
      const jpeg = Buffer.from(`ffd8ffe000040000ff${marker}000b080010002001011100ffd9`, 'hex');
      assert.deepEqual(inspectImageBuffer(jpeg), { mimeType: 'image/jpeg', ext: 'jpg', width: 32, height: 16 });
    }
    for (const chunk of ['VP8 ', 'VP8X', 'VP8L']) {
      const webp = Buffer.alloc(30);
      webp.write('RIFF');
      webp.writeUInt32LE(22, 4);
      webp.write('WEBP' + chunk, 8);
      webp.writeUInt32LE(10, 16);
      if (chunk === 'VP8 ') {
        webp.write('9d012a20001000', 23, 'hex');
      } else if (chunk === 'VP8X') {
        webp[24] = 31;
        webp[27] = 15;
      } else {
        webp[20] = 0x2f;
        webp.writeUInt32LE(31 + (15 << 14), 21);
      }
      assert.deepEqual(inspectImageBuffer(webp), { mimeType: 'image/webp', ext: 'webp', width: 32, height: 16 });
    }
    assert.equal(inspectImageBuffer(png.subarray(0, 15)), null);
    assert.equal(inspectImageBuffer(Buffer.from('ffd8ffe000104a', 'hex')), null);
    assert.equal(inspectImageBuffer(Buffer.from('RIFF....WEBPVP8X')), null);
    assert.equal(parseDroppedImagePath("'C:\\foo\\a.png'"), 'C:\\foo\\a.png');
    assert.equal(parseDroppedImagePath('"shot.webp"'), 'shot.webp');
    assert.equal(parseDroppedImagePath("& 'img.jpg'"), 'img.jpg');
    assert.equal(parseDroppedImagePath('a.ts'), null);
    assert.equal(parseDroppedImagePath('a\nb.png'), null);
    assert.equal(formatByteSize(512), '512 B');
    assert.equal(formatByteSize(43315), '42.3 KB');
    const opts = { homeDir: temp, workspaceRoot: root };
    const store = new AssetStore(opts);
    await assert.rejects(store.ingestBuffer(Buffer.from('fake'), { label: 'fake.png' }), /unsupported/);
    await assert.rejects(store.ingestBuffer(Buffer.alloc(MAX_IMAGE_BYTES + 1)), /10 MB/);
    await assert.rejects(store.ingestBuffer(Buffer.alloc(0)), /empty/);
    const info = await store.ingestBuffer(png);
    assert.match(info.asset.id, /^img_[a-f0-9]{12}$/);
    assert.deepEqual(await store.ingestBuffer(png), info);
    assert.equal(store.listSessionAssets().length, 1);
    assert.equal(await new AssetStore(opts).readAssetBytes(info.asset.id), null);
    assert.equal(await store.readAssetBytes('../outside'), null);
    const restored = await store.restoreArchiveAsset({ id: '../outside', kind: 'image' }, png);
    assert.equal(restored.asset.id, info.asset.id);
    await assert.rejects(store.restoreArchiveAsset(info.asset, Buffer.from('invalid')), /unsupported/);
  });

  await check('PDF and audio signatures, metadata, drop paths and kind-specific limits', async () => {
    const store = new AssetStore({ homeDir: temp, workspaceRoot: root });
    assert.deepEqual(inspectMediaBuffer(Buffer.concat([Buffer.from('\ufeff \n'), pdf])),
      { kind: 'file', ext: 'pdf', mimeType: 'application/pdf', pages: 2 });
    assert.deepEqual(inspectMediaBuffer(pcmWav()),
      { kind: 'audio', ext: 'wav', mimeType: 'audio/wav', audioFormat: 'wav', durationSec: 1 });
    for (const bytes of [mp3, Buffer.from('fffb9064', 'hex'), Buffer.from('fff34800', 'hex')]) {
      assert.equal(inspectMediaBuffer(bytes)?.audioFormat, 'mp3');
    }
    for (const bytes of [Buffer.from('%PDF-x.y'), Buffer.from('RIFFxxxxFAKE'), Buffer.from('ID3'),
      Buffer.from('49443304000080000000', 'hex'), Buffer.from('fffd9064', 'hex'), Buffer.from('fffbfc64', 'hex'), Buffer.alloc(64)]) {
      assert.equal(inspectMediaBuffer(bytes), null);
    }
    for (const label of ['bad.pdf', 'bad.wav', 'bad.mp3']) {
      await assert.rejects(store.ingestBuffer(Buffer.from('plain text'), { label }), /unsupported/);
    }
    for (const name of ['a.PDF', 'b.wav', 'c.mp3', 'd.png']) {
      assert.equal(parseDroppedMediaPath("& '" + name + "'"), name);
    }
    assert.equal(parseDroppedMediaPath('a.ts'), null);
    assert.equal(parseDroppedMediaPath('a\nb.pdf'), null);
    const audio = await store.ingestBuffer(mp3);
    const part = await store.resolveContentPart(audio.asset);
    assert.ok(part?.type === 'input_audio' && part.input_audio.format === 'mp3');
    assert.match((await store.restoreArchiveAsset(audio.asset, pdf)).asset.id, /^doc_/);
    const file = path.join(temp, 'large.bin');
    const large = Buffer.alloc(MAX_PDF_BYTES + 1);
    for (const header of [pcmWav(), mp3, pdf]) {
      header.copy(large);
      await assert.rejects(store.ingestBuffer(large), /20 MB/);
    }
    await fs.writeFile(file, large.subarray(0, 12 * 1024 * 1024));
    assert.ok(await hasMediaHeader(file));
    assert.equal((await store.ingestFile(file)).asset.kind, 'file');
    await fs.writeFile(file, pngHeader(32, 12 * 1024 * 1024));
    await assert.rejects(store.ingestFile(file), /10 MB/);
  });

  await check('Asset refs hydrate only on the wire in all four protocols', async () => {
    const store = new AssetStore({ homeDir: temp, workspaceRoot: root });
    const png = pngHeader();
    const { asset } = await store.ingestBuffer(png);
    const part = store.toAssetRefPart(asset);
    const data = png.toString('base64');
    const url = 'data:image/png;base64,' + data;
    const expected = {
      'openai-chat': { type: 'image_url', image_url: { url, detail: 'auto' } },
      'openai-responses': { type: 'input_image', image_url: url, detail: 'auto' },
      anthropic: { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
      gemini: { inlineData: { mimeType: 'image/png', data } },
    };
    const messages: LLMInferInput['messages'] = [{ role: 'user', content: [part] }];
    const overhead = estimateMessagesTokens([{ role: 'user', content: [] }], []);
    assert.equal(estimateMessagesTokens(messages, []) - overhead, 1000);
    assert.equal(estimateMessagesTokens([{ role: 'user', content: [
      { type: 'asset_ref', asset: { id: 'voice', kind: 'audio' } },
    ] }], []) - overhead, 500);
    const doc = (await store.ingestBuffer(pdf, { label: 'spec.pdf' })).asset;
    const wav = (await store.ingestBuffer(pcmWav())).asset;
    assert.match(doc.id, /^doc_[a-f0-9]{12}$/);
    assert.match(wav.id, /^aud_[a-f0-9]{12}$/);
    const file = { filename: 'spec.pdf', file_data: 'data:application/pdf;base64,' + pdf.toString('base64') };
    const voice = { type: 'input_audio', input_audio: { format: 'wav', data: pcmWav().toString('base64') } };
    const native = {
      'openai-chat': [{ type: 'file', file }, voice],
      'openai-responses': [{ type: 'input_file', ...file }, voice],
      anthropic: [{ type: 'document', title: file.filename,
        source: { type: 'base64', media_type: 'application/pdf', data: pdf.toString('base64') } }],
      gemini: [{ inlineData: { mimeType: 'application/pdf', data: pdf.toString('base64') } },
        { inlineData: { mimeType: 'audio/wav', data: voice.input_audio.data } }],
    };
    for (const [byteLength, expectedCost] of [[160_000, 2000], [MAX_PDF_BYTES, 50_000]] as const) {
      const ref = store.toAssetRefPart({ ...doc, byteLength });
      assert.equal(estimateMessagesTokens([{ role: 'user', content: [ref] }], []) - overhead, expectedCost);
    }
    for (const [ref, cost] of [[doc, 1500], [wav, 500]] as const) {
      for (const part of [store.toAssetRefPart(ref), (await store.resolveContentPart(ref))!]) {
        assert.equal(estimateMessagesTokens([{ role: 'user', content: [part] }], []) - overhead, cost);
      }
    }
    const original = globalThis.fetch;
    try {
      for (const protocol of Object.keys(expected) as Array<keyof typeof expected>) {
        let sent: unknown;
        globalThis.fetch = async (_, init) => {
          const body = JSON.parse(String(init?.body));
          sent = body.contents?.[0].parts ?? body.input?.[0].content ?? body.messages.at(-1).content;
          return Response.json({
            choices: [{ message: { content: 'ok' } }], output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
            content: [{ type: 'text', text: 'ok' }], candidates: [{ content: { parts: [{ text: 'ok' }] } }],
          });
        };
        const provider = createLLMProvider({
          protocol, model: 'offline', apiKey: 'test', baseUrl: 'https://offline.invalid', stream: false,
          resolveAsset: ref => store.resolveContentPart(ref),
        });
        await provider.inferStep({ packet: { parentId: null } as LLMInferInput['packet'], messages, step: 1, maxSteps: 1, tools: [] });
        assert.deepEqual(sent, [expected[protocol]], protocol);
        assert.ok(!JSON.stringify(messages).includes(data));
        const refs = protocol === 'anthropic' ? [doc] : [doc, wav];
        const media: LLMInferInput['messages'] = [{ role: 'user', content: refs.map(ref => store.toAssetRefPart(ref)) }];
        await provider.inferStep({ packet: { parentId: null } as LLMInferInput['packet'], messages: media, step: 1, maxSteps: 1, tools: [] });
        assert.deepEqual(sent, native[protocol], protocol);
        assert.ok(!JSON.stringify(media).includes(pdf.toString('base64')));
      }
    } finally {
      globalThis.fetch = original;
    }
  });

  await check('Anthropic rejects audio before submission or inference and accepts PDF', async () => {
    const session = await createAllmindSession({ workspaceRoot: root, homeDir: temp, protocol: 'anthropic', provider: offline });
    const original = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = async () => { requests++; throw new Error('Unexpected network request'); };
    try {
      const error = /Audio attachments are not supported by the anthropic protocol/;
      const before = session.engine.exportBlackboard().entries;
      await assert.rejects(session.submit('', { attachments: [{ bytes: mp3 }] }), error);
      assert.deepEqual(session.getAssetStore().listSessionAssets(), []);
      const { asset } = await session.stageBuffer(pcmWav(), 'voice.wav');
      const staged = session.getStagedAssets();
      await assert.rejects(session.submit('inspect'), error);
      assert.deepEqual(session.getStagedAssets(), staged);
      assert.deepEqual(session.getSessionRecord().turns, []);
      assert.deepEqual(session.engine.exportBlackboard().entries, before);
      assert.ok(!session.engine.getStatus().rootIntentId);
      const router = new MutableLLMProvider(session.getActiveConfig(), 'offline');
      const store = session.getAssetStore();
      for (const part of [store.toAssetRefPart(asset), (await store.resolveContentPart(asset))!]) {
        await assert.rejects(router.inferStep({
          packet: { parentId: null } as LLMInferInput['packet'], step: 1, maxSteps: 1,
          messages: [{ role: 'user', content: [part] }], tools: [],
        }), error);
      }
      assert.equal(requests, 0);
      session.clearStagedAssets();
      await session.submit('', { attachments: [{ bytes: pdf }] });
      await session.engine.waitForQuiescence(5000);
      assert.equal(session.getSessionRecord().turns[0]?.text, 'Inspect the attached file(s).');
    } finally {
      globalThis.fetch = original;
      session.dispose();
    }
  });

  await check('Image staging commands, deduplication and transactional turn limits', async () => {
    assert.deepEqual(parseCliArgs(['exec', 'check ui', '-i', 'a.png', '--image', 'b.jpg']).images, ['a.png', 'b.jpg']);
    assert.throws(() => parseCliArgs(['inspect', 'file.zip', '-i', 'a.png']));
    const session = await createAllmindSession({
      homeDir: temp, workspaceRoot: root, provider: offline,
      readClipboard: async () => ({ kind: 'image', bytes: pngHeader(77), label: 'clip.png' }),
    });
    const out = new PassThrough();
    let log = '';
    out.on('data', chunk => { log += chunk; });
    const command = (text: string) => handleSlashCommand(text, {
      session, renderer: new TerminalRenderer(out, out), studio: new Studio(), exit() {},
    });
    try {
      const file = path.join(outside, 'test  file.png');
      await fs.writeFile(file, pngHeader());
      await command(`/attach "${file}"`);
      await command('/attach');
      assert.match(log, /\[1\] test  file.png/);
      await command('/paste');
      await command('/paste');
      assert.equal(session.getStagedAssets().length, 2);
      await command('/attach rm 1');
      assert.equal(session.getStagedAssets()[0]?.asset.label, 'clip.png');
      await command('/attach rm');
      await command('/attach');
      assert.match(log, /No staged attachment/);
      for (let i = 1; i <= 8; i++) await session.stageImageBuffer(pngHeader(i));
      await session.stageImageBuffer(pngHeader(1));
      await assert.rejects(session.stageImageBuffer(pngHeader(9)), /8 images/);
      await assert.rejects(session.submit('too many', { images: [file] }), /8 images/);
      assert.equal(session.getStagedAssets().length, 8);
      await command('/attach clear');
      assert.equal(session.getStagedAssets().length, 0);
      const images = [1, 2, 3].map(n => ({ bytes: pngHeader(n, 9 * 1024 * 1024) }));
      await assert.rejects(session.submit('too large', { images }), /24 MB/);
      assert.equal(session.getSessionRecord().turns.length, 0);
      assert.equal(session.engine.exportBlackboard().entries.length, 0);
      await session.stageClipboardImage();
      await session.submit('');
      await session.engine.waitForQuiescence(5000);
      assert.equal(session.getSessionRecord().turns[0]?.text, 'Inspect the attached image(s).');
      assert.equal(session.getStagedAssets().length, 0);
    } finally {
      session.dispose();
    }
  });

  await check('Workspace vision, relay tools, session isolation and multimodal ZIP round trip', async () => {
    const workspaceRoot = path.join(temp, 'vision');
    const targetRoot = path.join(temp, 'restored');
    await fs.mkdir(workspaceRoot);
    await fs.mkdir(targetRoot);
    const external = path.join(outside, 'secret.png');
    await fs.writeFile(external, pngHeader(40));
    await fs.writeFile(path.join(workspaceRoot, 'shot.png'), pngHeader(41));
    await fs.writeFile(path.join(workspaceRoot, 'other.bin'), pngHeader(42));
    await fs.writeFile(path.join(workspaceRoot, 'binary.bin'), Buffer.from([0, 1, 255]));
    const hops: string[][] = [];
    let externalId = '';
    const provider = scriptedProvider(async input => {
      hops.push(input.messages.flatMap(m => Array.isArray(m.content)
        ? m.content.flatMap(p => p.type === 'asset_ref' ? [p.asset.id] : []) : []));
      const call = hops.length === 1 ? tool('read_file', { path: 'other.bin' })
        : hops.length === 2 ? tool('view_asset', { assetId: externalId })
        : tool('surface', { message: 'done', urgency: 'final' });
      return { content: '', toolCalls: [call] };
    });
    const source = await createAllmindSession({ homeDir: temp, workspaceRoot, provider, mode: 'workspace-write' });
    const target = await createAllmindSession({ homeDir: temp, workspaceRoot: targetRoot, provider: offline });
    try {
      const expanded = await source.workspace.expandAtFileMentions('@shot.png @../outside/secret.png', source.policy);
      assert.deepEqual(expanded.referencedFiles, ['shot.png']);
      assert.equal(expanded.expandedText, '@shot.png @../outside/secret.png');
      const read = (path: string) => source.tools.get('read_file')!.execute({ path });
      await assert.rejects(async () => read('../outside/secret.png'));
      await assert.rejects(async () => read('binary.bin'), /Binary file cannot be read/);
      const result = await read('shot.png');
      assert.ok(typeof result !== 'string' && result.parts?.[0]?.type === 'asset_ref');
      const shotId = result.parts[0].asset.id;
      assert.match(result.output, /Image: shot.png \(image\/png, 41x16, 24 B, assetId=img_/);
      externalId = (await source.stageImageFile(external)).asset.id;
      for (const assetId of ['img_000000000000', '../outside/secret.png']) {
        await assert.rejects(async () => source.tools.get('view_asset')!.execute({ assetId }), /Unknown session asset/);
      }
      assert.equal((await source.submit('compare @shot.png', { images: ['shot.png'] })).kind, 'started');
      await source.engine.waitForQuiescence(5000);
      const rootEntry = source.engine.exportBlackboard().entries.find(e => e.type === 'root_intent');
      assert.deepEqual(rootEntry?.assets?.map(a => a.id), [externalId, shotId]);
      const readAsset = source.getAssetStore().listSessionAssets().find(a => a.label === 'other.bin')!;
      assert.deepEqual(hops[0], [externalId, shotId]);
      assert.ok(hops[1]?.includes(readAsset.id));
      assert.ok(hops[2]?.includes(externalId));
      assert.equal((await source.submit('again @shot.png')).kind, 'injected');
      await source.engine.waitForQuiescence(5000);
      assert.ok(hops.at(-1)?.includes(shotId));
      const graph = source.getGraphSnapshot();
      assert.match(JSON.stringify(graph.nodes.T1?.messagesSnapshot), /asset_ref/);
      assert.doesNotMatch(JSON.stringify(source.saveSession()), /base64,|iVBORw0KGgo/);
      const state = new FluxInspectorState();
      state.openTab('board');
      const drawer = renderInspectorDrawer({
        state, snapshot: source.getEngineSnapshot(), graph, telemetry: source.getTelemetry(),
        depth: source.getDepth(), width: 110, maxRows: 25, useColor: false,
      });
      assert.match(drawer.text, /📎/);
      const archive = await source.exportSession('images.zip');
      const bytes = await fs.readFile(archive.zipPath);
      const files = readZipBuffer(bytes);
      const manifest = JSON.parse(files.get('manifest.json')!.toString());
      assert.equal(manifest.assets.length, 3);
      assert.deepEqual(files.get(`assets/${readAsset.id}.png`), pngHeader(42));
      assert.equal(decodeSessionArchiveZip(bytes).format, 'allmind-session-archive');
      assert.equal(decodeSessionZipBuffer(bytes).assetBlobs.length, 3);
      const badZip = createZipArchive([...files].map(([path, data]) => ({
        path, data: path.startsWith('assets/') ? Buffer.from('bad image') : data,
      })));
      assert.throws(() => decodeSessionZipBuffer(badZip), /Invalid or oversized archive image/);
      const output = new PassThrough();
      const view = () => target.tools.get('view_asset')!.execute({ assetId: externalId });
      await assert.rejects(async () => view(), /Unknown session asset/);
      await handleSlashCommand('/import ' + archive.zipPath, {
        session: target, renderer: new TerminalRenderer(output, output), studio: new Studio(), exit() {},
      });
      assert.equal(target.getSessionRecord().assets?.length, 3);
      assert.deepEqual((await target.getAssetStore().readAssetBytes(readAsset.id))?.bytes, pngHeader(42));
      const reopened = await view();
      assert.ok(typeof reopened !== 'string' && reopened.parts?.[0]?.type === 'asset_ref');
      const saved = target.saveSession();
      target.reset();
      await assert.rejects(async () => view(), /Unknown session asset/);
      await target.stageImageBuffer(pngHeader(43));
      assert.ok(target.resumeSession(saved.id));
      assert.equal(target.getStagedAssets().length, 0);
      assert.ok(await view());
    } finally {
      source.dispose();
      target.dispose();
    }
  });
  await check('Media mentions, tool relays, CLI flags and native archive restoration', async () => {
    const args = parseCliArgs(['exec', 'analyze', '-a', 'spec.pdf', '--attach', 'clip.mp3', '-i', 'ui.png']);
    assert.deepEqual(args.attachments, ['spec.pdf', 'clip.mp3']);
    assert.deepEqual(args.images, ['ui.png']);
    const workspaceRoot = path.join(temp, 'media');
    const targetRoot = path.join(temp, 'media-import');
    await fs.mkdir(workspaceRoot);
    await fs.mkdir(targetRoot);
    const files = [['spec.pdf', pdf], ['clip.wav', pcmWav()]] as const;
    for (const [name, data] of files) await fs.writeFile(path.join(workspaceRoot, name), data);
    await fs.writeFile(path.join(outside, 'secret.pdf'), pdf);
    const hops: string[][] = [];
    const provider = scriptedProvider(async input => {
      hops.push(input.messages.flatMap(m => Array.isArray(m.content)
        ? m.content.flatMap(p => p.type === 'asset_ref' ? [p.asset.id] : []) : []));
      const next = files[hops.length - 1];
      return { content: '', toolCalls: [next ? tool('read_file', { path: next[0] })
        : tool('surface', { message: 'done', urgency: 'final' })] };
    });
    const source = await createAllmindSession({ homeDir: temp, workspaceRoot, provider, mode: 'workspace-write' });
    const target = await createAllmindSession({ homeDir: temp, workspaceRoot: targetRoot, provider: offline });
    try {
      const largePath = path.join(workspaceRoot, 'oversized.bin');
      for (const [header, limit, expected] of [
        [pdf, MAX_PDF_BYTES, /20 MB/], [pcmWav(), MAX_PDF_BYTES, /20 MB/], [pngHeader(), MAX_IMAGE_BYTES, /10 MB/],
      ] as const) {
        await fs.writeFile(largePath, header);
        await fs.truncate(largePath, limit + 1);
        await assert.rejects(async () => source.tools.get('read_file')!.execute({ path: 'oversized.bin' }), expected);
      }
      const prompt = 'inspect @spec.pdf @clip.wav @../outside/secret.pdf';
      const expanded = await source.workspace.expandAtFileMentions(prompt, source.policy);
      assert.deepEqual(expanded.mediaFiles.map(f => f.relPath), ['spec.pdf', 'clip.wav']);
      assert.deepEqual(expanded.imageFiles, []);
      assert.equal(expanded.expandedText, prompt);
      const cjkExpanded = await source.workspace.expandAtFileMentions('请查看@spec.pdf（两页），再听@clip.wav。', source.policy);
      assert.deepEqual(cjkExpanded.mediaFiles.map(f => f.relPath), ['spec.pdf', 'clip.wav']);
      const ids: string[] = [];
      for (const [name] of files) {
        const result = await source.tools.get('read_file')!.execute({ path: name });
        assert.ok(typeof result !== 'string' && result.parts?.[0]?.type === 'asset_ref');
        assert.match(result.output, ids.length ? /Audio: clip.wav .*1.0s.*assetId=aud_/ : /PDF: spec.pdf .*2 pages.*assetId=doc_/);
        const assetId = result.parts[0].asset.id;
        ids.push(assetId);
        assert.ok(await source.tools.get('view_asset')!.execute({ assetId }));
      }
      for (const assetId of ['doc_000000000000', '../outside/secret.pdf']) {
        await assert.rejects(async () => source.tools.get('view_asset')!.execute({ assetId }), /Unknown session asset/);
      }
      await source.submit('read both files');
      await source.engine.waitForQuiescence(5000);
      assert.ok(hops[1]?.includes(ids[0]!));
      assert.ok(hops[2]?.includes(ids[1]!));
      await source.submit(prompt, { attachments: ['spec.pdf'] });
      await source.engine.waitForQuiescence(5000);
      assert.deepEqual(hops.at(-1), ids);
      const archive = await source.exportSession('media.zip');
      const bytes = await fs.readFile(archive.zipPath);
      assert.equal(decodeSessionArchiveZip(bytes).format, 'allmind-session-archive');
      const entries = readZipBuffer(bytes);
      assert.deepEqual(entries.get(`assets/${ids[0]}.pdf`), pdf);
      assert.deepEqual(entries.get(`assets/${ids[1]}.wav`), pcmWav());
      const output = new PassThrough();
      await handleSlashCommand('/import ' + archive.zipPath, {
        session: target, renderer: new TerminalRenderer(output, output), studio: new Studio(), exit() {},
      });
      assert.deepEqual(target.getSessionRecord().assets?.map(a => a.kind), ['file', 'audio']);
      for (const [index, assetId] of ids.entries()) {
        assert.deepEqual((await target.getAssetStore().readAssetBytes(assetId))?.bytes, files[index]![1]);
        const result = await target.tools.get('view_asset')!.execute({ assetId });
        assert.ok(typeof result !== 'string' && result.parts?.[0]?.type === 'asset_ref');
        assert.equal(result.parts[0].asset.id, assetId);
      }
    } finally {
      source.dispose();
      target.dispose();
    }
  });

  console.log(`\n${passed} tests passed.`);
} finally {
  delete process.env.ALLMIND_HOME;
  Object.assign(process.env, savedEnv);
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
}
