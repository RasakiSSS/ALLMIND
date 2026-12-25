import type {
  BlackboardSerializedState,
  FiberStreamEvent,
  LLMProtocol,
  LLMProvider,
  ReasoningEffort,
  SurfaceOutput,
  TraceEvent,
} from 'flux-mind';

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

export type EffortLevel = ReasoningEffort | 'max' | (string & {});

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

export interface SessionRecord {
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
  turns: SessionTurnRecord[];
  blackboard: BlackboardSerializedState;
  telemetry?: SessionTelemetrySnapshot;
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
  provider?: LLMProvider;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  temperature?: number;
  defaultMaxSteps?: number;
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
  command: 'repl' | 'exec' | 'help' | 'version';
  prompt?: string;
  cwd?: string;
  mode?: PermissionMode;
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
