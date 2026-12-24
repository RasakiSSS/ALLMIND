import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { LLMInferInput, LLMProvider } from 'flux-mind';
import { PassThrough } from 'node:stream';
import { createLLMProvider, ToolRegistry } from 'flux-mind';
import { ConfigStore } from './config/store.js';
import { ApprovalBroker, extractCommandPrefix, isSafeReadOnlyShellCommand } from './security/approvals.js';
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
    await assert.rejects(call('write_file', { path: 'a', content: 'x' }));
    await assert.rejects(call('edit_file', { path: 'a', oldText: 'x', newText: 'y' }));
    await assert.rejects(call('run_shell', { command: 'echo nope' }));
    policy.setMode('workspace-write');
    await call('write_file', { path: 'a', content: 'x' });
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
      async inferStep() { return { content: '', toolCalls: [tool('die', {})] }; },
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
      const latest = [...input.messages].reverse().find((message) => message.role === 'tool');
      assert.ok(latest?.role === 'tool');
      assert.match(latest.content, /version=2/);
      assert.doesNotMatch(latest.content, /version=1/);
      return { content: '', toolCalls: [tool('surface', { message: 'fresh-read-ok', urgency: 'final' }), tool('die', {})] };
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
      return { content: '', toolCalls: [tool('die', {})] };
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
  const offline = scriptedProvider(async () => ({ content: '', toolCalls: [tool('die', {})] }));

  await check('Mode defaults, aliases and strict command classification', () => {
    assert.equal(normalizePermissionMode(), 'auto-edit');
    assert.equal(normalizePermissionMode('read-only'), 'plan');
    assert.equal(normalizePermissionMode('workspace-write'), 'full-auto');
    assert.throws(() => normalizePermissionMode('invalid'), /Invalid permission mode/);
    for (const mode of ['plan', 'auto-edit', 'ask', 'full-auto']) {
      assert.equal(normalizePermissionMode(mode), mode);
    }
    for (const command of ['git status -sb', 'git diff', 'git log --oneline', 'pwd', 'node -v', 'tsc --noEmit']) {
      assert.ok(isSafeReadOnlyShellCommand(command), command);
    }
    for (const command of ['ls > x', 'pwd; ls', 'git branch new', 'git diff --output=x', 'ls | echo', 'node script']) {
      assert.ok(!isSafeReadOnlyShellCommand(command), command);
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
    assert.equal(requests.length, 0);
    await shell('echo first');
    assert.equal(requests.length, 1);
    decision = 'allow_prefix';
    await shell('echo second');
    await shell('echo third');
    assert.equal(requests.length, 2);
    const restored = new ApprovalBroker(options);
    assert.ok(restored.isPrefixAllowed('echo fourth'));
    assert.ok(!restored.isPrefixAllowed('echoes'));
    assert.ok(!restored.isPrefixAllowed('echo x && pwd'));
    assert.ok(!new ApprovalBroker({ ...options, workspaceRoot: outside }).isPrefixAllowed('echo fourth'));
    decision = 'deny';
    await assert.rejects(shell('exit 4'), /Permission denied/);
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
      assert.equal(formatToolDispatch('search_files', { pattern: 'abc', path: 'src' }, false), 'Search "abc" in src');
      assert.equal(formatToolDispatch('run_shell', { command: 'pwd' }, false), 'Run pwd');
      assert.match(formatToolDone('edit_file', false, 20, false), /✗ edit_file.*20ms/);
    } finally {
      session.dispose();
    }
  });

  await check('Isolated profiles, protocol factories, primary and probe routing', async () => {
    const store = new ConfigStore({ homeDir: path.join(temp, 'profiles') });
    assert.deepEqual(Object.keys(store.load().providers), ['openai', 'openai-chat', 'anthropic', 'gemini', 'deepseek']);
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
      session.setProvider('gemini');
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
      providerName: 'anthropic',
      model: 'override',
      effort: 'low',
      mode: 'plan',
    });
    try {
      assert.equal(resumed.getActiveConfig().providerName, 'anthropic');
      assert.equal(resumed.getActiveConfig().model, 'override');
      assert.equal(resumed.getActiveConfig().reasoningEffort, 'low');
      assert.equal(resumed.policy.getMode(), 'plan');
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
        toolCalls: [tool('surface', { message: 'streamed answer', urgency: 'final' }), tool('die', {})],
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
    assert.deepEqual(completeSlashCommand('/mo').map(spec => spec.name), ['/model', '/mode']);
    assert.equal(completeSlashCommand('/model x').length, 0);
    assert.equal(completeSlashCommand('hello').length, 0);
    assert.equal(completeSlashCommand('/').length, 18);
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
      assert.match(transcript, /ALLMIND v0.2.0/);
    } finally {
      tui.exit();
      await running;
    }
    assert.equal(input.isRaw, false);
    assert.ok(transcript.includes('\x1b[?2004h'));
    assert.ok(transcript.includes('\x1b[?2004l'));
    assert.ok(session.engine.isDisposed());
  });

  await check('CLI argument parsing', () => {
    assert.equal(parseCliArgs(['exec', 'run']).mode, 'full-auto');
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
    assert.equal(args.mode, 'full-auto');
    assert.equal(args.studioPort, 4500);
    assert.equal(args.json, true);
    assert.throws(() => parseCliArgs(['--mode', 'bad']));
    assert.throws(() => parseCliArgs(['--protocol', 'bad']));
    assert.throws(() => parseCliArgs(['--effort', 'bad']));
    assert.equal(parseCliArgs([]).command, 'repl');
    assert.equal(parseCliArgs(['exec', 'do']).prompt, 'do');
    assert.equal(parseCliArgs(['-p', 'do']).command, 'exec');
    assert.equal(parseCliArgs(['--cwd', 'x']).cwd, 'x');
    assert.equal(parseCliArgs(['--mode', 'read-only']).mode, 'plan');
    assert.equal(parseCliArgs(['--studio']).studioPort, 4399);
    assert.equal(parseCliArgs(['--json']).json, true);
    assert.equal(parseCliArgs(['--help']).command, 'help');
    assert.equal(parseCliArgs(['--version']).command, 'version');
  });
  console.log(`\n${passed} tests passed.`);
} finally {
  delete process.env.ALLMIND_HOME;
  Object.assign(process.env, savedEnv);
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
}
