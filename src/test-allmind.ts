import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { LLMInferInput, LLMProvider } from 'flux-mind';
import { PassThrough } from 'node:stream';
import { createLLMProvider, ToolRegistry } from 'flux-mind';
import { ConfigStore } from './config/store.js';
import { parseConfigToml, serializeConfigToml } from './config/toml.js';
import { fetchProviderModels } from './config/models.js';
import { ApprovalBroker, extractCommandPrefix, isHighRiskOrOutsideShellCommand, isSafeReadOnlyShellCommand } from './security/approvals.js';
import { SessionStore } from './session/store.js';
import { createCodingTools } from './tools/index.js';
import { normalizePermissionMode, type ApprovalRequest, type ApprovalDecision } from './types.js';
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
import { readZipArchive } from './utils/zip.js';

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
    assert.equal(completeSlashCommand('/').length, 27);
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
    const session = await createAllmindSession({ ...options, provider: offline });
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
      assert.match(transcript, /ALLMIND v0.4.0/);
      tui.composer.clear(); // Clear '/workspace ' from composer
      input.write('\x07'); // Ctrl+G opens Flux Inspector
      assert.equal(tui.inspector.open, true);
      assert.equal(tui.inspector.tab, 'topo');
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
  console.log(`\n${passed} tests passed.`);
} finally {
  delete process.env.ALLMIND_HOME;
  Object.assign(process.env, savedEnv);
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
}
