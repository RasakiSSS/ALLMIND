import type { ClipboardReader } from './media/clipboard.js';
import type {
  AssetRef,
  BlackboardSerializedState,
  DepthPreset,
  FiberStreamEvent,
  FluxEngineOptions,
  LLMProtocol,
  LLMProvider,
  ReasoningEffort,
  SpawnPriority,
  SurfaceOutput,
  ThoughtConstraints,
  TraceEvent,
} from 'flux-mind';

export const ALLMIND_VERSION = '0.7.0';

export type PermissionMode = 'read-only' | 'ask' | 'workspace-write' | 'full-access';

export type PermissionModeInput =
  | PermissionMode
  | 'plan'
  | 'ask-for-approval'
  | 'auto-edit'
  | 'approve-for-me'
  | 'full-auto';

export function normalizePermissionMode(raw?: string): PermissionMode {
  switch (raw?.trim().toLowerCase()) {
    case 'read-only':
    case 'plan':
      return 'read-only';
    case 'ask':
    case 'ask-for-approval':
      return 'ask';
    case undefined:
    case '':
    case 'workspace-write':
    case 'auto-edit':
    case 'approve-for-me':
      return 'workspace-write';
    case 'full-access':
    case 'full-auto':
      return 'full-access';
    default:
      throw new Error(`Invalid permission mode "${raw}". Expected read-only, ask, workspace-write or full-access.`);
  }
}

export type EffortLevel = Exclude<ReasoningEffort, 'off'>;

export type DepthSetting = 'unlimited' | DepthPreset | number;

export function parseDepthSetting(raw?: string | number): DepthSetting | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 10) {
      throw new Error(`Invalid depth energy "${raw}". Expected >= 10 or unlimited | quick | standard | deep | long.`);
    }
    return Math.floor(raw);
  }
  const clean = raw.trim().toLowerCase();
  if (!clean) return undefined;
  if (clean === 'unlimited' || clean === 'inf' || clean === 'infinity' || clean === 'off') return 'unlimited';
  if (clean === 'quick' || clean === 'standard' || clean === 'deep' || clean === 'long') return clean;
  if (/^\d+$/.test(clean)) {
    const value = Number(clean);
    if (!Number.isSafeInteger(value) || value < 10) {
      throw new Error(`Invalid depth energy "${raw}". Minimum energy is 10.`);
    }
    return value;
  }
  throw new Error(`Invalid depth "${raw}". Expected unlimited, quick (30), standard (100), deep (250), long (400), or an integer >= 10.`);
}

export function parseEffortSetting(raw?: string): EffortLevel | 'off' | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const clean = raw.trim();
  if (/[\s\x00-\x1f\x7f]/.test(clean)) {
    throw new Error(`Invalid reasoning effort "${raw}". Expected a single token such as off, low, medium, high, xhigh, or max.`);
  }
  const lower = clean.toLowerCase();
  if (lower === 'off' || lower === 'none') return 'off';
  if (['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(lower)) return lower as EffortLevel;
  return clean as EffortLevel;
}

export interface ProviderProfile {
  name: string;
  protocol: LLMProtocol;
  baseUrl?: string;
  apiKeyEnv?: string;
  apiKey?: string;
  defaultModel: string;
  models?: string[];
  reasoningEffort?: EffortLevel | 'off';
  stream?: boolean;
  timeoutMs?: number;
  maxTokens?: number;
  contextWindowTokens?: number;
}

export function defaultContextWindowForModel(model: string): number {
  const value = model.toLowerCase();
  if (value.startsWith('gemini-')) return 512_000;
  if (value.startsWith('claude-')) return 200_000;
  if (/^(gpt-5|gpt-4\.1|o3|o4)/.test(value)) return 272_000;
  if (value.startsWith('deepseek-')) return 128_000;
  return 200_000;
}

export interface ProviderUsageSample {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  authoritative: boolean;
}

export interface GenerationMetrics {
  genNumber: number;
  thoughtId?: string;
  step?: number;
  maxSteps?: number;
  model: string;
  streaming: boolean;
  startedAt: number;
  ttftMs: number | null;
  streamMs: number;
  totalMs: number;
  streamTokPerSec: number;
  e2eTokPerSec: number;
  contextTokens: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheHitRate: number;
  outputTokens: number;
  reasoningTokens: number;
  contentToolTokens: number;
  authoritative: boolean;
}

export interface TurnMetricsSummary {
  turnNumber: number;
  steps: number;
  outputTokens: number;
  reasoningTokens: number;
  contentToolTokens: number;
  totalMs: number;
}

export interface SessionTelemetrySnapshot {
  questionCount: number;
  generationCount: number;
  contextWindowTokens: number;
  latestContextTokens: number;
  cumUncachedInputTokens: number;
  cumCachedInputTokens: number;
  cumOutputTokens: number;
  cumReasoningTokens: number;
  cumContentToolTokens: number;
  activeCall: GenerationMetrics | null;
  lastCall: GenerationMetrics | null;
  currentTurn: TurnMetricsSummary | null;
}

export interface AllmindConfig {
  version: 1;
  defaultProvider: string;
  defaultMode: PermissionMode;
  defaultDepth?: DepthSetting;
  defaultModel?: string;
  defaultReasoningEffort?: EffortLevel | 'off';
  probeModel?: string;
  providers: Record<string, ProviderProfile>;
}

export interface ResolvedProviderConfig {
  providerName: string;
  protocol: LLMProtocol;
  baseUrl?: string;
  apiKey: string;
  apiKeyEnv?: string;
  model: string;
  probeModel?: string;
  reasoningEffort?: EffortLevel;
  stream: boolean;
  timeoutMs?: number;
  maxTokens?: number;
  hasApiKey: boolean;
  contextWindowTokens?: number;
}

export type ApprovalKind = 'shell' | 'file_write' | 'file_edit';
export type ApprovalDecision = 'allow_once' | 'allow_prefix' | 'deny';

export interface ApprovalRequest {
  id: string;
  kind: ApprovalKind;
  toolName: string;
  summary: string;
  command?: string;
  prefix?: string;
  relPath?: string;
  diffText?: string;
  added?: number;
  removed?: number;
}

export type ApprovalHandler = (
  request: ApprovalRequest,
  signal?: AbortSignal,
) => Promise<ApprovalDecision>;

export interface FileEditDiffRecord {
  id: string;
  toolName: 'write_file' | 'edit_file';
  relPath: string;
  diffText: string;
  added: number;
  removed: number;
  timestamp: number;
}

export interface UndoEntry extends Omit<FileEditDiffRecord, 'toolName'> {
  absPath: string;
  existed: boolean;
  previousContent: string;
}

export interface WorkspaceInfo {
  workspaceRoot: string;
  gitRoot: string | null;
  gitBranch: string | null;
  gitDirtyCount: number;
  instructionFiles: string[];
  instructionsText: string;
}

export interface SessionTurnRecord {
  timestamp: number;
  kind: 'user' | 'surface' | 'tool' | 'diff';
  text: string;
  meta?: Record<string, unknown>;
}

export type InspectorTab = 'topo' | 'node' | 'board' | 'stats';

export interface RecordedNodeStep {
  step: number;
  maxSteps: number;
  timestamp: number;
  epoch: number;
  energy?: number;
  model: string;
  messageCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  durationMs: number;
  ttftMs: number | null;
  reasoning?: string;
  content?: string;
  toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  error?: string;
}

export interface RecordedNodeToolEvent {
  timestamp: number;
  epoch: number;
  dispatchId?: string;
  toolName: string;
  args?: Record<string, unknown>;
  ok?: boolean;
  durationMs?: number;
  outputPreview?: string;
  dedupMode?: string;
}

export type RecordedFiberStatus =
  | 'queued'
  | 'running'
  | 'waiting_tool'
  | 'tool_relay'
  | 'waiting_join'
  | 'archived'
  | 'dead'
  | 'stopped'
  | 'killed'
  | 'evicted'
  | 'error';

export interface RecordedFiberNode {
  id: string;
  role?: string;
  provider?: string;
  constraints?: ThoughtConstraints;
  originKind?: 'root' | 'tool_relay' | 'spawn' | 'review' | 'resonance';
  priority?: SpawnPriority;
  relayDepth?: number;
  relayFromThoughtId?: string;
  onResultFocus?: string;
  completedRelayTools?: string[];
  parentId: string | null;
  forkedFromId?: string;
  forkReason?: string;
  rootIntentId?: string;
  isMainline: boolean;
  baseEpoch: number;
  latestEpoch: number;
  status: RecordedFiberStatus;
  focusPrompt: string;
  contextTags: string[];
  initialEnergy?: number;
  energy?: number;
  unlimitedEnergy?: boolean;
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  endSummary?: string;
  maxSteps: number;
  stepsExecuted: number;
  totalInputTokens: number;
  totalCachedInputTokens: number;
  totalOutputTokens: number;
  totalReasoningTokens: number;
  steps: RecordedNodeStep[];
  tools: RecordedNodeToolEvent[];
  boardEntryIds: string[];
  surfaces: Array<{ timestamp: number; epoch: number; urgency: string; message: string }>;
  messagesSnapshot?: unknown[];
}

export interface RecordedBoardEvent {
  timestamp: number;
  epoch: number;
  action: 'write' | 'supersede';
  entryId: string;
  entryType?: string;
  actor?: string;
  reason?: string;
  summary: string;
}

export interface SessionGraphSnapshot {
  nodes: Record<string, RecordedFiberNode>;
  nodeOrder: string[];
  boardEvents: RecordedBoardEvent[];
}

export interface SubmitOptions {
  images?: Array<string | { bytes: Buffer; label?: string }>;
  attachments?: Array<string | { bytes: Buffer; label?: string }>;
}

export interface SessionRecord {
  assets?: AssetRef[];
  version: 1;
  id: string;
  title: string;
  workspaceRoot: string;
  gitBranch: string | null;
  createdAt: number;
  updatedAt: number;
  provider: string;
  protocol: LLMProtocol;
  model: string;
  reasoningEffort?: EffortLevel;
  mode: PermissionMode;
  depth?: DepthSetting;
  turns: SessionTurnRecord[];
  blackboard: BlackboardSerializedState;
  telemetry?: SessionTelemetrySnapshot;
  graph?: SessionGraphSnapshot;
}

export interface SessionSummary {
  id: string;
  title: string;
  workspaceRoot: string;
  gitBranch: string | null;
  createdAt: number;
  updatedAt: number;
  provider: string;
  model: string;
  turnCount: number;
}

interface LaunchOptions {
  continueLatest?: boolean;
  resumeSessionId?: string | true;
  providerName?: string;
  protocol?: LLMProtocol;
  effort?: EffortLevel | 'off';
  homeDir?: string;
}

export interface WorkspacePolicyOptions {
  workspaceRoot?: string;
  mode?: PermissionModeInput;
  allowOutsideWorkspace?: boolean;
  protectEnvFiles?: boolean;
}

export interface AllmindSessionOptions extends WorkspacePolicyOptions, LaunchOptions {
  readClipboard?: ClipboardReader;
  detectGitRoot?: boolean;
  probeModel?: string;
  reasoningEffort?: EffortLevel | 'off';
  stream?: boolean;
  maxTokens?: number;
  approvalHandler?: ApprovalHandler;
  onApproval?: ApprovalHandler;
  onFileDiff?: (record: FileEditDiffRecord) => void;
  onStream?: (event: FiberStreamEvent) => void;
  shellTimeoutMs?: number;
  toolDedupTtlMs?: number;
  provider?: LLMProvider;
  resolveProvider?: FluxEngineOptions['resolveProvider'];
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  temperature?: number;
  defaultMaxSteps?: number;
  maxRelayDepth?: number;
  maxAutoRelays?: number;
  maxSessionEnergy?: number | null;
  depth?: DepthSetting;
  maxConcurrency?: number;
  unlimitedEnergy?: boolean;
  initialEnergy?: number;
  traceFilePath?: string | null;
  onSurface?: (output: SurfaceOutput) => void;
  onTrace?: (event: TraceEvent) => void;
  contextWindowTokens?: number;
  onTelemetry?: (snapshot: SessionTelemetrySnapshot) => void;
}

export interface CliParsedArgs extends LaunchOptions {
  images?: string[];
  attachments?: string[];
  command: 'repl' | 'exec' | 'export' | 'import' | 'inspect' | 'help' | 'version';
  prompt?: string;
  exportSessionId?: string;
  archivePath?: string;
  inspectTab?: InspectorTab;
  outputPath?: string;
  cwd?: string;
  mode?: PermissionMode;
  depth?: DepthSetting;
  allowOutside?: boolean;
  model?: string;
  baseUrl?: string;
  studioPort?: number;
  enableStudio?: boolean;
  traceFile?: string;
  verbose: boolean;
  quiet: boolean;
  json: boolean;
}
