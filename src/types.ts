import type {
  BlackboardSerializedState,
  FiberStreamEvent,
  LLMProtocol,
  LLMProvider,
  ReasoningEffort,
  SurfaceOutput,
  TraceEvent,
} from 'flux-mind';

export type PermissionMode = 'plan' | 'auto-edit' | 'ask' | 'full-auto';

export function normalizePermissionMode(raw?: string): PermissionMode {
  switch (raw?.trim()) {
    case 'plan':
    case 'read-only':
      return 'plan';
    case 'ask':
      return 'ask';
    case 'workspace-write':
    case 'full-auto':
      return 'full-auto';
    case undefined:
    case '':
    case 'auto-edit':
      return 'auto-edit';
    default:
      throw new Error(`Invalid permission mode "${raw}". Expected plan, auto-edit, ask or full-auto.`);
  }
}

export interface ProviderProfile {
  name: string;
  protocol: LLMProtocol;
  baseUrl?: string;
  apiKeyEnv?: string;
  apiKey?: string;
  defaultModel: string;
  models?: string[];
  reasoningEffort?: ReasoningEffort;
  stream?: boolean;
  timeoutMs?: number;
  maxTokens?: number;
}

export interface AllmindConfig {
  version: 1;
  defaultProvider: string;
  defaultMode: PermissionMode;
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
  reasoningEffort?: ReasoningEffort;
  stream: boolean;
  timeoutMs?: number;
  maxTokens?: number;
  hasApiKey: boolean;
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
  reasoningEffort?: ReasoningEffort;
  mode: PermissionMode;
  turns: SessionTurnRecord[];
  blackboard: BlackboardSerializedState;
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
  effort?: ReasoningEffort;
  homeDir?: string;
}

export interface WorkspacePolicyOptions {
  workspaceRoot?: string;
  mode?: PermissionMode | 'read-only' | 'workspace-write';
  allowOutsideWorkspace?: boolean;
  protectEnvFiles?: boolean;
}

export interface AllmindSessionOptions extends WorkspacePolicyOptions, LaunchOptions {
  detectGitRoot?: boolean;
  probeModel?: string;
  reasoningEffort?: ReasoningEffort;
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
