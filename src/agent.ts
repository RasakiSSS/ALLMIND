import { createLLMProvider, FluxEngine } from 'flux-mind';
import type { LLMInferInput, LLMProvider, ReasoningEffort } from 'flux-mind';
import { ConfigStore } from './config/store.js';
import { ModelCatalogCache } from './config/models.js';
import type { FetchedModelInfo } from './config/models.js';
import { buildAllmindInstructions } from './prompts.js';
import { ApprovalBroker } from './security/approvals.js';
import { WorkspacePolicy } from './security/policy.js';
import { UndoStack } from './security/undo.js';
import { SessionStore } from './session/store.js';
import { estimateMessagesTokens } from './telemetry/estimator.js';
import { runWithFetchTelemetry } from './telemetry/fetch-tap.js';
import { TelemetryTracker } from './telemetry/tracker.js';
import { createCodingTools } from './tools/index.js';
import type {
  AllmindSessionOptions,
  EffortLevel,
  FileEditDiffRecord,
  PermissionMode,
  ProviderProfile,
  ResolvedProviderConfig,
  SessionRecord,
  SessionTelemetrySnapshot,
} from './types.js';
import { defaultContextWindowForModel, parseEffortSetting } from './types.js';
import { WorkspaceContext } from './workspace/context.js';

export class MutableLLMProvider implements LLMProvider {
  private primary?: LLMProvider;
  private probe?: LLMProvider;

  constructor(
    private config: ResolvedProviderConfig,
    private instructions: string,
    private readonly customProvider?: LLMProvider,
    private readonly temperature?: number,
    private readonly telemetry?: TelemetryTracker,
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
    const knownFlux: readonly string[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
    const wireEffort: ReasoningEffort | undefined = !reasoningEffort
      ? undefined
      : protocol === 'openai-chat' || protocol === 'openai-responses'
        ? (reasoningEffort as ReasoningEffort)
        : knownFlux.includes(reasoningEffort)
          ? (reasoningEffort as ReasoningEffort)
          : 'xhigh';
    return createLLMProvider({
      protocol,
      instructions: this.instructions,
      baseUrl,
      apiKey,
      model,
      reasoningEffort: wireEffort,
      stream,
      timeoutMs,
      maxTokens,
      temperature: this.temperature,
    });
  }

  async inferStep(input: LLMInferInput, signal?: AbortSignal) {
    let delegate: LLMProvider;
    if (input.packet.parentId !== null && this.config.probeModel) {
      this.probe ??= this.build(this.config.probeModel);
      delegate = this.probe;
    } else if (this.customProvider) {
      delegate = this.customProvider;
    } else {
      this.primary ??= this.build(this.config.model);
      delegate = this.primary;
    }
    if (!this.telemetry) return delegate.inferStep(input, signal);
    const handle = this.telemetry.beginCall({ thoughtId: input.packet.id, step: input.step, maxSteps: input.maxSteps,
      model: this.config.model, estimatedInputTokens: estimateMessagesTokens(input.messages, input.tools, this.instructions) });
    const wrappedInput: LLMInferInput = { ...input, onDelta: delta => {
      input.onDelta?.(delta);
      handle.onDelta(delta.kind === 'reasoning' ? 'reasoning' : delta.kind === 'tool_args' ? 'tool_args' : 'text', delta.delta);
    } };
    try {
      const { result, usage } = await runWithFetchTelemetry(() => delegate.inferStep(wrappedInput, signal));
      handle.finish(result, usage);
      return result;
    } catch (error) { handle.fail(); throw error; }
  }
}

export type AllmindSession = Awaited<ReturnType<typeof createAllmindSession>>;

export interface ModelListResult {
  models: FetchedModelInfo[];
  source: 'config' | 'remote' | 'fallback';
  error?: string;
}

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
  const telemetry = new TelemetryTracker({ contextWindowTokens: active.contextWindowTokens, onUpdate: options.onTelemetry });
  const modelCatalog = new ModelCatalogCache();
  const discoveredContexts = new Map<string, number>();
  const provider = new MutableLLMProvider(active, instructions(), options.provider, options.temperature, telemetry);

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
      record.telemetry = telemetry.exportSnapshot();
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
      maxForkContextChars: Math.max(48_000, Math.floor((active.contextWindowTokens ?? 200_000) * 3)),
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
    telemetry.importSnapshot(record.telemetry);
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
      const rawEffort = options.reasoningEffort ?? options.effort;
      const resolvedEffort = rawEffort === 'off' ? undefined : (rawEffort ?? selected.reasoningEffort);
      configure({
        ...selected,
        model: options.model ?? selected.model,
        reasoningEffort: resolvedEffort,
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
      telemetry.startTurn();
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
      telemetry.reset(active.contextWindowTokens);
      return current.engine;
    },
    dispose() {
      current.engine.dispose();
    },
    getActiveConfig() {
      return { ...active };
    },
    reloadConfig(): ResolvedProviderConfig {
      const config = configStore.load();
      const providerName = Object.hasOwn(config.providers, active.providerName)
        ? active.providerName
        : undefined;
      const refreshed = configStore.resolveActiveProvider(providerName ? { providerName } : {});
      if (options.mode === undefined) policy.setMode(config.defaultMode);
      telemetry.setContextWindow(refreshed.contextWindowTokens ?? 200_000);
      return configure(refreshed);
    },
    telemetry,
    getTelemetry(): SessionTelemetrySnapshot { return telemetry.exportSnapshot(); },
    setContextWindow(tokens: number) { active = { ...active, contextWindowTokens: tokens }; telemetry.setContextWindow(tokens); return configure(active); },
    getWorkspaceInfo() {
      return info;
    },
    getSessionRecord() {
      return current.record;
    },
    setMode(mode: PermissionMode) {
      policy.setMode(mode);
      configStore.persistSelection({ mode });
      configure(active);
    },
    setModel(model: string) {
      const configuredContext = configStore.hasExplicitContextWindow(active.providerName);
      const contextWindowTokens = configuredContext
        ? active.contextWindowTokens
        : discoveredContexts.get(model) ?? defaultContextWindowForModel(model);
      configStore.persistSelection({ providerName: active.providerName, model });
      return configure({ ...active, model, contextWindowTokens });
    },
    setReasoningEffort(reasoningEffort?: EffortLevel | 'off') {
      const parsed = reasoningEffort === undefined ? 'off' : parseEffortSetting(reasoningEffort);
      const next = parsed === 'off' ? undefined : parsed;
      configStore.persistSelection({ providerName: active.providerName, reasoningEffort: next ?? null });
      return configure({ ...active, reasoningEffort: next });
    },
    async getModelOptions(options: { forceRemote?: boolean } = {}): Promise<ModelListResult> {
      const config = configStore.load();
      const profile = config.providers[active.providerName] ?? {
        name: active.providerName,
        protocol: active.protocol,
        defaultModel: active.model,
      };
      const appendActive = (models: FetchedModelInfo[]) => {
        if (!models.some(model => model.id === active.model)) models.unshift({ id: active.model });
        return models;
      };
      if (profile.models?.length && !options.forceRemote) {
        return {
          models: appendActive(profile.models.map(id => ({ id }))),
          source: 'config',
        };
      }
      const fallback = () => appendActive(profile.defaultModel === active.model
        ? []
        : [{ id: profile.defaultModel }]);
      if (!active.hasApiKey) {
        return { models: fallback(), source: 'fallback', error: 'Provider API key is not configured.' };
      }
      try {
        const models = await modelCatalog.getModels(active, { forceRefresh: options.forceRemote });
        for (const model of models) {
          if (model.contextWindowTokens) discoveredContexts.set(model.id, model.contextWindowTokens);
        }
        return { models: appendActive(models), source: 'remote' };
      } catch (error) {
        return {
          models: fallback(),
          source: 'fallback',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    setProvider(providerName: string, model?: string) {
      const resolved = configStore.resolveActiveProvider({
        providerName,
        model,
        probeModel: options.probeModel,
        timeoutMs: options.timeoutMs,
        stream: options.stream,
        maxTokens: options.maxTokens,
      });
      configStore.persistSelection({ providerName, ...(model ? { model } : {}) });
      return configure(resolved);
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
