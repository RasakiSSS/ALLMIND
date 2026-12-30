import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { readClipboardImage } from './media/clipboard.js';
import { attachmentPrompt, MAX_ATTACHMENTS_PER_TURN, MAX_TURN_MEDIA_BYTES } from './media/media.js';
import { AssetStore, type StoredAssetInfo } from './session/assets.js';
import { createLLMProvider, DEPTH_BUDGETS, FluxEngine } from 'flux-mind';
import type { AssetRef, LLMProtocol, LLMInferInput, LLMProvider, ReasoningEffort, SessionArchiveData, ThoughtPacket } from 'flux-mind';
import { ConfigStore } from './config/store.js';
import { ModelCatalogCache } from './config/models.js';
import type { FetchedModelInfo } from './config/models.js';
import { buildAllmindInstructions } from './prompts.js';
import { ApprovalBroker } from './security/approvals.js';
import { WorkspacePolicy } from './security/policy.js';
import { UndoStack } from './security/undo.js';
import { SessionStore } from './session/store.js';
import { SessionGraphRecorder } from './session/recorder.js';
import { buildEngineArchiveFromRecord, importSessionZipFile } from './session/import.js';
import { exportSessionZip } from './session/export.js';
import { estimateMessagesTokens } from './telemetry/estimator.js';
import { runWithFetchTelemetry } from './telemetry/fetch-tap.js';
import { TelemetryTracker } from './telemetry/tracker.js';
import { createCodingTools } from './tools/index.js';
import type {
  AllmindSessionOptions,
  DepthSetting,
  EffortLevel,
  FileEditDiffRecord,
  PermissionMode,
  ProviderProfile,
  ResolvedProviderConfig,
  SessionGraphSnapshot,
  SessionRecord,
  SessionTelemetrySnapshot,
  SubmitOptions,
} from './types.js';
import { defaultContextWindowForModel, parseDepthSetting, parseEffortSetting } from './types.js';
import { WorkspaceContext } from './workspace/context.js';

const audioUnsupported = 'Audio attachments are not supported by the anthropic protocol. Switch to openai-chat, openai-responses, or gemini to send audio.';

export function assertProtocolSupportsAssets(protocol: LLMProtocol, assets: readonly AssetRef[]): void {
  if (protocol === 'anthropic' && assets.some(asset => asset.kind === 'audio')) throw new Error(audioUnsupported);
}

export class MutableLLMProvider implements LLMProvider {
  private assetStore?: AssetStore;
  private primary?: LLMProvider;
  private probe?: LLMProvider;
  private recorder?: SessionGraphRecorder;

  constructor(
    private config: ResolvedProviderConfig,
    private instructions: string,
    private readonly customProvider?: LLMProvider,
    private readonly temperature?: number,
    private readonly telemetry?: TelemetryTracker,
  ) {}

  setAssetStore(store?: AssetStore): void {
    this.assetStore = store;
  }

  setRecorder(recorder?: SessionGraphRecorder): void {
    this.recorder = recorder;
  }

  get name(): string {
    return this.customProvider?.name ?? `${this.config.providerName}/${this.config.model}`;
  }

  shouldUseProbe(packet: ThoughtPacket): boolean {
    if (!this.config.probeModel) return false;
    if (packet.role === 'probe') return true;
    if (packet.parentId === null) return false;
    if (packet.incomingRelay) {
      const origin = this.recorder?.providerForThought(packet.incomingRelay.fromThoughtId);
      return origin === `${this.config.providerName}/${this.config.probeModel}`;
    }
    if (packet.parentId.startsWith('resonance:quiescence_synthesis')) return false;
    return true;
  }

  resolveForPacket(packet: ThoughtPacket): LLMProvider {
    const useProbe = this.shouldUseProbe(packet);
    if (!useProbe) return this;
    const probeModel = this.config.probeModel!;
    return {
      name: `${this.config.providerName}/${probeModel}`,
      inferStep: (input, signal) => this.inferWithTarget(input, true, signal),
    };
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
    const wireEffort: ReasoningEffort | undefined = reasoningEffort
      ? (reasoningEffort as ReasoningEffort)
      : undefined;
    return createLLMProvider({
      protocol,
      instructions: this.instructions,
      resolveAsset: asset => this.assetStore?.resolveContentPart(asset) ?? null,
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
    return this.inferWithTarget(input, this.shouldUseProbe(input.packet), signal);
  }

  private async inferWithTarget(input: LLMInferInput, useProbe: boolean, signal?: AbortSignal) {
    if (!this.customProvider && this.config.protocol === 'anthropic' &&
        input.messages.some(message => Array.isArray(message.content) && message.content.some(part =>
          part.type === 'input_audio' || (part.type === 'asset_ref' && part.asset.kind === 'audio')))) {
      throw new Error(audioUnsupported);
    }
    const probeModel = useProbe ? this.config.probeModel : undefined;
    const selectedModel = probeModel ?? this.config.model;
    let delegate: LLMProvider;
    if (probeModel) {
      this.probe ??= this.build(probeModel);
      delegate = this.probe;
    } else if (this.customProvider) {
      delegate = this.customProvider;
    } else {
      this.primary ??= this.build(this.config.model);
      delegate = this.primary;
    }
    const providerLabel = probeModel
      ? `${this.config.providerName}/${probeModel}`
      : (this.customProvider?.name ?? `${this.config.providerName}/${this.config.model}`);
    const startedAt = Date.now();
    this.recorder?.onInferStart(input, selectedModel, providerLabel);
    if (!this.telemetry) {
      try {
        const result = await delegate.inferStep(input, signal);
        const totalMs = Date.now() - startedAt;
        this.recorder?.onInferFinish(input, result, {
          genNumber: 0,
          thoughtId: input.packet.id,
          step: input.step,
          maxSteps: input.maxSteps,
          model: selectedModel,
          streaming: false,
          startedAt,
          ttftMs: null,
          streamMs: totalMs,
          totalMs,
          streamTokPerSec: 0,
          e2eTokPerSec: 0,
          contextTokens: 0,
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheHitRate: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          contentToolTokens: 0,
          authoritative: false,
        });
        return result;
      } catch (error) {
        this.recorder?.onInferError(input, selectedModel, error, Date.now() - startedAt);
        throw error;
      }
    }
    const handle = this.telemetry.beginCall({ thoughtId: input.packet.id, step: input.step, maxSteps: input.maxSteps,
      model: selectedModel, estimatedInputTokens: estimateMessagesTokens(input.messages, input.tools, this.instructions) });
    const wrappedInput: LLMInferInput = { ...input, onDelta: delta => {
      input.onDelta?.(delta);
      handle.onDelta(delta.kind === 'reasoning' ? 'reasoning' : delta.kind === 'tool_args' ? 'tool_args' : 'text', delta.delta);
    } };
    try {
      const { result, usage } = await runWithFetchTelemetry(() => delegate.inferStep(wrappedInput, signal));
      const metrics = handle.finish(result, usage);
      this.recorder?.onInferFinish(input, result, metrics);
      return result;
    } catch (error) {
      handle.fail();
      this.recorder?.onInferError(input, selectedModel, error, Date.now() - startedAt);
      throw error;
    }
  }
}

export type AllmindSession = Awaited<ReturnType<typeof createAllmindSession>>;

export interface ModelListResult {
  models: FetchedModelInfo[];
  source: 'config' | 'remote' | 'fallback';
  error?: string;
}

function resolveDepthBudget(depth?: DepthSetting): { unlimitedEnergy: boolean; turnEnergy: number } {
  if (depth === undefined || depth === 'unlimited') return { unlimitedEnergy: true, turnEnergy: 100 };
  if (typeof depth === 'number') return { unlimitedEnergy: false, turnEnergy: depth };
  return { unlimitedEnergy: false, turnEnergy: DEPTH_BUDGETS[depth] };
}

export async function createAllmindSession(options: AllmindSessionOptions = {}) {
  const configStore = new ConfigStore(options);
  const workspace = new WorkspaceContext(options);
  const info = await workspace.inspect();
  const root = info.workspaceRoot;
  const store = new SessionStore(options);
  const loadedConfig = configStore.load();
  let activeDepth: DepthSetting = options.depth
    ?? (options.unlimitedEnergy === false
      ? (options.initialEnergy ?? 'standard')
      : (loadedConfig.defaultDepth ?? 'unlimited'));
  const policy = new WorkspacePolicy({
    ...options,
    workspaceRoot: root,
    mode: options.mode ?? loadedConfig.defaultMode,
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
      depth: activeDepth,
    });
  }

  const assetOptions = { homeDir: options.homeDir, workspaceRoot: root };
  let stagedAssets: StoredAssetInfo[] = [];

  function build(record: SessionRecord, engineArchive?: SessionArchiveData) {
    const assetStore = new AssetStore(assetOptions);
    assetStore.registerExisting(record.assets);
    for (const entry of record.blackboard.entries) assetStore.registerExisting(entry.assets);
    const recorder = new SessionGraphRecorder(record.graph);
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
      assetStore,
      shellTimeoutMs: options.shellTimeoutMs,
      approvals,
      undoStack,
      getCacheVersion: () => workspace.mutationVersion,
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
      const assets = assetStore.listSessionAssets();
      if (assets.length) record.assets = assets;
      record.telemetry = telemetry.exportSnapshot();
      recorder.syncEngineSnapshot(engine.getSnapshot('live'));
      record.graph = recorder.exportSnapshot();
      store.saveSession(record);
      return record;
    }

    const budget = resolveDepthBudget(record.depth ?? activeDepth);
    const engine = new FluxEngine({
      provider,
      resolveProvider: packet => options.resolveProvider?.(packet) ?? provider.resolveForPacket(packet),
      tools,
      maxRelayDepth: options.maxRelayDepth ?? options.maxAutoRelays ?? 128,
      maxUnpinnedToolResultChars: 2400,
      maxConcurrency: options.maxConcurrency ?? 4,
      unlimitedEnergy: budget.unlimitedEnergy,
      maxSessionEnergy: options.maxSessionEnergy ?? null,
      defaultImpulseEnergy: budget.turnEnergy,
      autoReplenishOnIdle: true,
      enableQuiescenceGuard: true,
      quiet: true,
      traceFilePath: options.traceFilePath ?? null,
      toolDedupTtlMs: options.toolDedupTtlMs ?? 3000,
      onStream: options.onStream,
      onSurface(output) {
        recorder.onSurface(output);
        record.turns.push({ timestamp: output.timestamp, kind: 'surface', text: output.message });
        options.onSurface?.(output);
      },
      onTrace(event) {
        recorder.onTrace(event);
        if (event.type === 'ENGINE_QUIESCENT') saveSession();
        options.onTrace?.(event);
      },
    });
    if (engineArchive) {
      engine.importSession(engineArchive);
    } else if (record.blackboard.entries.length || record.graph?.nodeOrder.length) {
      engine.importSession(buildEngineArchiveFromRecord(record));
    } else {
      engine.importBlackboard(record.blackboard);
    }
    provider.setRecorder(recorder);
    provider.setAssetStore(assetStore);
    return { record, assetStore, tools, undoStack, diffs, engine, recorder, saveSession };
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
    const knownProvider = Object.hasOwn(configStore.load().providers, record.provider);
    const config = !knownProvider || (record.provider === active.providerName && record.protocol === active.protocol)
      ? active
      : configStore.resolveActiveProvider({ providerName: record.provider, protocol: record.protocol });
    activeDepth = options.depth ?? record.depth ?? activeDepth;
    const next = build(record);
    current.engine.dispose();
    current = next;
    stagedAssets = [];
    telemetry.importSnapshot(record.telemetry);
    policy.setMode(options.mode ?? record.mode);
    configure({
      ...config,
      model: knownProvider ? record.model : active.model,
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

  function addAttachment(queue: StoredAssetInfo[], info: StoredAssetInfo): StoredAssetInfo {
    const existing = queue.find(item => item.asset.id === info.asset.id);
    if (existing) return existing;
    if (queue.length >= MAX_ATTACHMENTS_PER_TURN) throw new Error(`At most ${MAX_ATTACHMENTS_PER_TURN} images or other attachments per turn.`);
    const total = queue.reduce((sum, item) => sum + (item.asset.byteLength ?? 0), info.asset.byteLength ?? 0);
    if (total > MAX_TURN_MEDIA_BYTES) throw new Error('Attachments exceed the 24 MB per-turn limit.');
    queue.push(info);
    return info;
  }

  async function stage(attachment: string | { bytes: Buffer; label?: string }): Promise<StoredAssetInfo> {
    const session = current;
    const pending = new AssetStore(assetOptions);
    const info = typeof attachment === 'string' ? await pending.ingestFile(attachment) : await pending.ingestBuffer(attachment.bytes, attachment);
    if (session !== current || session.engine.isDisposed()) throw new Error('Session is no longer active');
    const added = addAttachment(stagedAssets, info);
    session.assetStore.adopt(pending);
    return structuredClone(added);
  }

  function stageFile(filePath: string, baseDir = root) {
    return stage(path.resolve(baseDir, filePath));
  }

  function stageBuffer(bytes: Buffer, label?: string) {
    return stage({ bytes, label });
  }

  async function stageClipboardImage(): Promise<{ staged: StoredAssetInfo[]; reason?: string }> {
    const session = current;
    const result = await (options.readClipboard ?? readClipboardImage)();
    if (result.kind === 'empty') return { staged: [], reason: result.reason };
    if (session !== current) throw new Error('Session changed during clipboard read.');
    if (result.kind === 'image') return { staged: [await stageBuffer(result.bytes, result.label)] };
    const staged = new Map<string, StoredAssetInfo>();
    for (const file of result.paths) {
      const info = await stageFile(file);
      staged.set(info.asset.id, info);
    }
    return { staged: [...staged.values()] };
  }

  return {
    stageFile,
    stageBuffer,
    stageImageFile: stageFile,
    stageImageBuffer: stageBuffer,
    stageClipboardImage,
    getAssetStore: () => current.assetStore,
    getStagedAssets: () => structuredClone(stagedAssets),
    clearStagedAssets: () => stagedAssets.splice(0).length,
    removeStagedAsset(indexOrId?: number | string): StoredAssetInfo | null {
      const index = typeof indexOrId === 'string' ? stagedAssets.findIndex(a => a.asset.id === indexOrId)
        : (indexOrId ?? stagedAssets.length) - 1;
      return Number.isInteger(index) && index >= 0 ? stagedAssets.splice(index, 1)[0] ?? null : null;
    },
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
    async submit(text: string, submitOptions?: SubmitOptions) {
      const session = current;
      const { expandedText, referencedFiles, mediaFiles } = await workspace.expandAtFileMentions(text, policy);
      // Keep unaccepted attachments out of session membership if validation fails.
      const pending = new AssetStore(assetOptions);
      const queue: StoredAssetInfo[] = [];
      for (const attachment of [...(submitOptions?.images ?? []), ...(submitOptions?.attachments ?? [])]) {
        addAttachment(queue, typeof attachment === 'string' ? await pending.ingestFile(path.resolve(root, attachment))
          : await pending.ingestBuffer(attachment.bytes, attachment));
      }
      for (const file of mediaFiles) addAttachment(queue, await pending.ingestFile(file.absPath, file.relPath));
      const combined = stagedAssets.slice();
      for (const info of queue) addAttachment(combined, info);
      const assets = combined.map(info => info.asset);
      assertProtocolSupportsAssets(active.protocol, assets);
      const parts = assets.map(asset => session.assetStore.toAssetRefPart(asset));
      const media = parts.length ? { parts } : {};
      if (!text.trim() && assets.length) text = attachmentPrompt(assets);
      const prompt = expandedText.trim() ? expandedText : text;
      const { engine, record } = session;
      if (session !== current || engine.isDisposed()) throw new Error('Session is no longer active');
      session.assetStore.adopt(pending);
      telemetry.startTurn();
      if (!record.turns.length && record.title === 'New session') {
        record.title = text.trim().split('\n')[0]!.slice(0, 80) || record.title;
      }
      record.turns.push({ timestamp: Date.now(), kind: 'user', text, meta: { referencedFiles, ...(assets.length ? { assets } : {}) } });
      stagedAssets = [];
      const { turnEnergy } = resolveDepthBudget(activeDepth);
      if (engine.getStatus().rootIntentId) {
        return { kind: 'injected' as const, ...engine.injectUserInput(prompt, { energy: turnEnergy, ...media }) };
      }
      return { kind: 'started' as const, rootIntentId: engine.startIntent(prompt, { energy: options.initialEnergy ?? turnEnergy, ...media }) };
    },
    stop(reason?: string) {
      current.engine.stop(reason);
    },
    reset() {
      current.engine.dispose();
      current = build(newRecord());
      stagedAssets = [];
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
      if (options.mode === undefined && policy.getMode() !== config.defaultMode) {
        policy.setMode(config.defaultMode);
        workspace.invalidateFileCache();
      }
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
      if (policy.getMode() !== mode) workspace.invalidateFileCache();
      policy.setMode(mode);
      configStore.persistSelection({ mode });
      configure(active);
    },
    getDepth(): DepthSetting {
      return activeDepth;
    },
    setDepth(depth: DepthSetting): DepthSetting {
      const next = parseDepthSetting(depth) ?? 'unlimited';
      const prevUnlimited = resolveDepthBudget(activeDepth).unlimitedEnergy;
      const nextUnlimited = resolveDepthBudget(next).unlimitedEnergy;
      if (prevUnlimited !== nextUnlimited && !current.engine.isQuiescent()) {
        throw new Error('Use /stop before switching between unlimited and finite depth.');
      }
      activeDepth = next;
      current.record.depth = next;
      configStore.persistSelection({ depth: next });
      if (prevUnlimited !== nextUnlimited || current.engine.isQuiescent()) {
        const saved = current.saveSession();
        const rebuilt = build(saved);
        current.engine.dispose();
        current = rebuilt;
      }
      return activeDepth;
    },
    killThought(thoughtId: string, reason = 'manual_kill') {
      const result = current.engine.killThought(thoughtId, reason);
      if (result.ok) current.saveSession();
      return result;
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
    getEngineSnapshot() {
      return current.engine.getSnapshot('live');
    },
    getGraphSnapshot(): SessionGraphSnapshot {
      current.recorder.syncEngineSnapshot(current.engine.getSnapshot('live'));
      return current.recorder.exportSnapshot();
    },
    supersedeBlackboardEntry(entryId: string, reason = 'manual_memory_surgery') {
      const result = current.engine.supersedeEntry(entryId, reason);
      if (result.ok) current.saveSession();
      return result;
    },
    async importSession(zipPath: string) {
      if (!current.engine.isQuiescent()) throw new Error('Use /stop before importing a session.');
      const previous = current;
      const imported = await importSessionZipFile(zipPath, {
        workspaceRoot: root, gitBranch: info.gitBranch,
        defaultProvider: active.providerName, defaultProtocol: active.protocol,
        defaultModel: active.model, defaultMode: policy.getMode(),
      });
      const restored = new AssetStore(assetOptions);
      for (const blob of imported.assetBlobs) await restored.restoreArchiveAsset(blob.asset, blob.bytes);
      if (previous !== current || !current.engine.isQuiescent()) {
        throw new Error('Session changed during import. Retry when idle.');
      }
      const { record, engineArchive, format, nodeCount, boardEntryCount } = imported;
      const originalId = record.id;
      while (store.loadSession(root, record.id)) {
        record.id = `${originalId}-${randomBytes(2).toString('hex')}`;
      }
      engineArchive.session.id = record.id;
      record.mode = policy.getMode();
      store.saveSession(record);
      activeDepth = record.depth ?? activeDepth;
      const next = build(record, engineArchive);
      current.engine.dispose();
      current = next;
      stagedAssets = [];
      if (record.telemetry) telemetry.importSnapshot(record.telemetry);
      else telemetry.reset(active.contextWindowTokens);
      return { format, record, nodeCount, boardEntryCount };
    },
    async exportSession(outputPath?: string) {
      const saved = current.saveSession();
      return exportSessionZip(saved, {
        outputPath,
        defaultDir: root,
        assetStore: current.assetStore,
        energyLedger: current.engine.getEnergyLedger(),
      });
    },
  };
}
