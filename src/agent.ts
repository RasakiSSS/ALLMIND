import { createLLMProvider, FluxEngine } from 'flux-mind';
import type { LLMInferInput, LLMProvider, ReasoningEffort } from 'flux-mind';
import { ConfigStore } from './config/store.js';
import { buildAllmindInstructions } from './prompts.js';
import { ApprovalBroker } from './security/approvals.js';
import { WorkspacePolicy } from './security/policy.js';
import { UndoStack } from './security/undo.js';
import { SessionStore } from './session/store.js';
import { createCodingTools } from './tools/index.js';
import type {
  AllmindSessionOptions,
  FileEditDiffRecord,
  PermissionMode,
  ProviderProfile,
  ResolvedProviderConfig,
  SessionRecord,
} from './types.js';
import { WorkspaceContext } from './workspace/context.js';

export class MutableLLMProvider implements LLMProvider {
  private primary?: LLMProvider;
  private probe?: LLMProvider;

  constructor(
    private config: ResolvedProviderConfig,
    private instructions: string,
    private readonly customProvider?: LLMProvider,
    private readonly temperature?: number,
  ) {}

  get name(): string {
    return this.customProvider?.name ?? this.config.providerName;
  }

  configure(patch: Partial<ResolvedProviderConfig> & { instructions?: string }): void {
    const { instructions, ...config } = patch;
    this.instructions = instructions ?? this.instructions;
    this.config = { ...this.config, ...config };
    this.config.hasApiKey = Boolean(this.config.apiKey);
    this.primary = undefined;
    this.probe = undefined;
  }

  private build(model: string): LLMProvider {
    const { protocol, baseUrl, apiKey, reasoningEffort, stream, timeoutMs, maxTokens } = this.config;
    return createLLMProvider({
      protocol,
      instructions: this.instructions,
      baseUrl,
      apiKey,
      model,
      reasoningEffort,
      stream,
      timeoutMs,
      maxTokens,
      temperature: this.temperature,
    });
  }

  inferStep(input: LLMInferInput, signal?: AbortSignal) {
    if (this.customProvider) return this.customProvider.inferStep(input, signal);
    if (input.packet.parentId !== null && this.config.probeModel) {
      this.probe ??= this.build(this.config.probeModel);
      return this.probe.inferStep(input, signal);
    }
    this.primary ??= this.build(this.config.model);
    return this.primary.inferStep(input, signal);
  }
}

export type AllmindSession = Awaited<ReturnType<typeof createAllmindSession>>;

export async function createAllmindSession(options: AllmindSessionOptions = {}) {
  const configStore = new ConfigStore(options);
  const workspace = new WorkspaceContext(options);
  const info = await workspace.inspect();
  const root = info.workspaceRoot;
  const store = new SessionStore(options);
  const policy = new WorkspacePolicy({
    ...options,
    workspaceRoot: root,
    mode: options.mode ?? configStore.load().defaultMode,
  });
  const approvals = new ApprovalBroker({
    workspaceRoot: root,
    homeDir: options.homeDir,
    handler: options.approvalHandler ?? options.onApproval,
  });
  const instructions = () => buildAllmindInstructions({
    ...info,
    mode: policy.getMode(),
    platform: process.platform,
  });
  let active = configStore.resolveActiveProvider({
    ...options,
    reasoningEffort: options.reasoningEffort ?? options.effort,
  });
  const provider = new MutableLLMProvider(active, instructions(), options.provider, options.temperature);

  function newRecord(): SessionRecord {
    return store.createSession({
      workspaceRoot: root,
      gitBranch: info.gitBranch,
      provider: active.providerName,
      protocol: active.protocol,
      model: active.model,
      reasoningEffort: active.reasoningEffort,
      mode: policy.getMode(),
    });
  }

  function build(record: SessionRecord) {
    const undoStack = new UndoStack();
    const diffs: FileEditDiffRecord[] = [];
    for (let i = record.turns.length - 1; i >= 0 && diffs.length < 30; i--) {
      const { kind, timestamp, text, meta } = record.turns[i]!;
      if (kind !== 'diff' || !meta) continue;
      const { id, toolName, relPath, added, removed } = meta;
      if (typeof id === 'string' && typeof relPath === 'string'
        && (toolName === 'write_file' || toolName === 'edit_file')
        && typeof added === 'number' && typeof removed === 'number') {
        diffs.push({ id, toolName, relPath, added, removed, timestamp, diffText: text });
      }
    }
    const tools = createCodingTools(policy, {
      shellTimeoutMs: options.shellTimeoutMs,
      approvals,
      undoStack,
      onWorkspaceMutated: () => workspace.invalidateFileCache(),
      onFileDiff(diff) {
        diffs.unshift(diff);
        if (diffs.length > 30) diffs.pop();
        const { timestamp, diffText, ...meta } = diff;
        record.turns.push({ timestamp, kind: 'diff', text: diffText, meta });
        options.onFileDiff?.(diff);
      },
    });

    function saveSession(): SessionRecord {
      record.blackboard = engine.exportBlackboard();
      store.saveSession(record);
      return record;
    }

    const engine = new FluxEngine({
      provider,
      tools,
      defaultMaxSteps: options.defaultMaxSteps ?? 16,
      maxAutoRelays: 8,
      maxConcurrency: options.maxConcurrency ?? 4,
      unlimitedEnergy: options.unlimitedEnergy ?? true,
      autoReplenishOnIdle: true,
      enableQuiescenceGuard: true,
      quiet: true,
      traceFilePath: options.traceFilePath ?? null,
      toolDedupTtlMs: 0,
      onStream: options.onStream,
      onSurface(output) {
        record.turns.push({ timestamp: Date.now(), kind: 'surface', text: output.message });
        options.onSurface?.(output);
      },
      onTrace(event) {
        if (event.type === 'ENGINE_QUIESCENT') saveSession();
        options.onTrace?.(event);
      },
    });
    engine.importBlackboard(record.blackboard);
    return { record, tools, undoStack, diffs, engine, saveSession };
  }

  let current = build(newRecord());

  function configure(config: ResolvedProviderConfig): ResolvedProviderConfig {
    active = config;
    provider.configure({ ...active, instructions: instructions() });
    Object.assign(current.record, {
      provider: active.providerName,
      protocol: active.protocol,
      model: active.model,
      reasoningEffort: active.reasoningEffort,
      mode: policy.getMode(),
    });
    return { ...active };
  }

  function resumeSession(idOrLatest: string | true = true): SessionRecord | null {
    const record = idOrLatest === true || idOrLatest === 'latest'
      ? store.loadLatestSession(root)
      : store.loadSession(root, idOrLatest);
    if (!record) return null;
    const config = record.provider === active.providerName && record.protocol === active.protocol
      ? active
      : configStore.resolveActiveProvider({ providerName: record.provider, protocol: record.protocol });
    const next = build(record);
    current.engine.dispose();
    current = next;
    policy.setMode(options.mode ?? record.mode);
    configure({
      ...config,
      model: record.model,
      reasoningEffort: record.reasoningEffort,
    });
    return record;
  }

  if (options.resumeSessionId || options.continueLatest) {
    const launchConfig = active;
    const restored = resumeSession(options.resumeSessionId ?? true);
    if (restored) {
      const selected = options.providerName || options.protocol ? launchConfig : active;
      configure({
        ...selected,
        model: options.model ?? selected.model,
        reasoningEffort: options.reasoningEffort ?? options.effort ?? selected.reasoningEffort,
        baseUrl: options.baseUrl ?? selected.baseUrl,
      });
    }
    if (!restored && options.resumeSessionId) {
      current.engine.dispose();
      throw new Error(`Session not found: ${options.resumeSessionId}`);
    }
  }

  return {
    policy,
    workspace,
    approvals,
    configStore,
    get tools() {
      return current.tools;
    },
    get engine() {
      return current.engine;
    },
    async submit(text: string) {
      const session = current;
      const { expandedText, referencedFiles } = await workspace.expandAtFileMentions(text, policy);
      const { engine, record } = session;
      if (session !== current || engine.isDisposed()) throw new Error('Session is no longer active');
      if (!record.turns.length && record.title === 'New session') {
        record.title = text.trim().split('\n')[0]!.slice(0, 80) || record.title;
      }
      record.turns.push({ timestamp: Date.now(), kind: 'user', text, meta: { referencedFiles } });
      if (engine.getStatus().rootIntentId) {
        return { kind: 'injected' as const, ...engine.injectUserInput(expandedText) };
      }
      return { kind: 'started' as const, rootIntentId: engine.startIntent(expandedText, options.initialEnergy) };
    },
    stop(reason?: string) {
      current.engine.stop(reason);
    },
    reset() {
      current.engine.dispose();
      current = build(newRecord());
      return current.engine;
    },
    dispose() {
      current.engine.dispose();
    },
    getActiveConfig() {
      return { ...active };
    },
    getWorkspaceInfo() {
      return info;
    },
    getSessionRecord() {
      return current.record;
    },
    setMode(mode: PermissionMode) {
      policy.setMode(mode);
      configure(active);
    },
    setModel(model: string) {
      return configure({ ...active, model });
    },
    setReasoningEffort(reasoningEffort?: ReasoningEffort) {
      return configure({ ...active, reasoningEffort });
    },
    setProvider(providerName: string, model?: string) {
      return configure(configStore.resolveActiveProvider({
        providerName,
        model,
        probeModel: options.probeModel,
        timeoutMs: options.timeoutMs,
        stream: options.stream,
        maxTokens: options.maxTokens,
      }));
    },
    upsertProvider(profile: ProviderProfile) {
      return configStore.upsertProvider(profile);
    },
    async undo() {
      const stack = current.undoStack;
      const entry = stack.peek();
      if (entry) {
        const checked = await policy.resolvePath(entry.absPath, 'write');
        if (checked.absPath !== entry.absPath) throw new Error('Undo target changed');
      }
      const result = await stack.undoLast();
      if (result.ok) workspace.invalidateFileCache();
      return result;
    },
    getRecentDiffs() {
      return current.diffs.slice();
    },
    listSessions(limit?: number) {
      return store.listSessions(root, limit);
    },
    resumeSession,
    renameSession(title: string) {
      current.record.title = title;
      return current.saveSession();
    },
    saveSession() {
      return current.saveSession();
    },
  };
}
