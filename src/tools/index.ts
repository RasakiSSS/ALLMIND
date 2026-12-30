import type { ApprovalBroker } from '../security/approvals.js';
import type { UndoStack } from '../security/undo.js';
import type { FileEditDiffRecord } from '../types.js';
import { ToolRegistry } from 'flux-mind';
import { WorkspacePolicy } from '../security/policy.js';
import { registerFsTools } from './fs-tools.js';
import { registerShellTool } from './shell-tool.js';
import type { AssetStore } from '../session/assets.js';

export interface CodingToolOptions {
  assetStore?: AssetStore;
  shellTimeoutMs?: number;
  approvals?: ApprovalBroker;
  undoStack?: UndoStack;
  onFileDiff?: (record: FileEditDiffRecord) => void;
  onWorkspaceMutated?: () => void;
  getCacheVersion?: () => number;
}

export function createCodingTools(
  policy: WorkspacePolicy,
  options?: CodingToolOptions,
): ToolRegistry {
  const registry = new ToolRegistry();
  registerFsTools(registry, policy, options);
  registerShellTool(registry, policy, options);
  return registry;
}
