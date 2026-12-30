import { inspectMediaBuffer, maxBytesForMediaKind } from '../media/media.js';
import { createZipArchive } from '../utils/zip.js';
import { matchesAssetKind, mediaAssetId } from './assets.js';
import type { ArchiveAssetBlob } from './export.js';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  decodeSessionArchiveZip,
  FluxEngine,
  readZipBuffer,
  type EngineEnergyLedger,
  type LLMProtocol,
  type LLMProvider,
  type SessionArchiveData,
  type SpawnPriority,
  type SurfaceOutput,
  type ThoughtConstraints,
} from 'flux-mind';
import {
  defaultContextWindowForModel,
  normalizePermissionMode,
  parseDepthSetting,
  parseEffortSetting,
  type DepthSetting,
  type InspectorTab,
  type PermissionMode,
  type RecordedBoardEvent,
  type RecordedFiberNode,
  type RecordedFiberStatus,
  type RecordedNodeStep,
  type RecordedNodeToolEvent,
  type SessionGraphSnapshot,
  type SessionRecord,
  type SessionTelemetrySnapshot,
  type SessionTurnRecord,
} from '../types.js';
import { FluxInspectorState, renderInspectorDrawer } from '../ui/inspector.js';
import { SessionGraphRecorder } from './recorder.js';

export interface ImportArchiveOptions {
  workspaceRoot?: string;
  gitBranch?: string | null;
  defaultProvider?: string;
  defaultProtocol?: LLMProtocol;
  defaultModel?: string;
  defaultMode?: PermissionMode;
}

export interface ImportedSessionArchive {
  assetBlobs: ArchiveAssetBlob[];
  format: 'allmind-session-archive' | 'flux-mind-session-archive';
  record: SessionRecord;
  engineArchive: SessionArchiveData;
  nodeCount: number;
  boardEntryCount: number;
}

type JsonRow = Record<string, unknown>;

const VALID_PROTOCOLS = new Set<LLMProtocol>(['openai-chat', 'openai-responses', 'anthropic', 'gemini']);
const VALID_STATUSES = new Set<RecordedFiberStatus>([
  'queued', 'running', 'waiting_tool', 'tool_relay', 'waiting_join',
  'archived', 'dead', 'stopped', 'killed', 'evicted', 'error',
]);

function parseJsonObject(text: string, label: string): JsonRow {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as JsonRow;
  } catch {
    // Fall through to structured location error.
  }
  throw new Error(`Invalid JSON object in ${label}`);
}

function parseJsonlFile(files: Map<string, Buffer>, filePath: string): JsonRow[] {
  const bytes = files.get(filePath);
  if (!bytes) return [];
  const rows: JsonRow[] = [];
  for (const [index, line] of bytes.toString('utf8').split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    rows.push(parseJsonObject(line, `${filePath}:${index + 1}`));
  }
  return rows;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function bool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function parseProtocolOrDefault(raw: unknown, fallback: LLMProtocol): LLMProtocol {
  return typeof raw === 'string' && VALID_PROTOCOLS.has(raw as LLMProtocol) ? (raw as LLMProtocol) : fallback;
}

function parsePriority(raw: unknown): SpawnPriority | undefined {
  return raw === 'high' || raw === 'normal' || raw === 'low' ? raw : undefined;
}

function parseStatus(raw: unknown): RecordedFiberStatus {
  return typeof raw === 'string' && VALID_STATUSES.has(raw as RecordedFiberStatus)
    ? (raw as RecordedFiberStatus)
    : 'dead';
}

function parseOriginKind(raw: unknown): RecordedFiberNode['originKind'] {
  return raw === 'root' || raw === 'tool_relay' || raw === 'spawn' || raw === 'review' || raw === 'resonance'
    ? raw
    : undefined;
}

function parseConstraints(raw: unknown): ThoughtConstraints | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as JsonRow;
  const out: ThoughtConstraints = {};
  if (typeof obj.allowSurface === 'boolean') out.allowSurface = obj.allowSurface;
  if (Array.isArray(obj.allowedTools)) out.allowedTools = stringList(obj.allowedTools);
  if (typeof obj.maxSliceEntries === 'number' && Number.isFinite(obj.maxSliceEntries)) out.maxSliceEntries = obj.maxSliceEntries;
  if (typeof obj.maxTokens === 'number' && Number.isFinite(obj.maxTokens)) out.maxTokens = obj.maxTokens;
  return Object.keys(out).length ? out : undefined;
}

function sanitizeSessionId(raw: unknown, fallbackTimestamp: number): string {
  const candidate = typeof raw === 'string' ? raw.trim() : '';
  if (/^[\w-]+$/.test(candidate)) return candidate;
  const cleaned = candidate.replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  if (cleaned) return cleaned;
  const stamp = new Date(fallbackTimestamp).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

function safeDepth(raw: unknown): DepthSetting | undefined {
  if (raw === undefined || raw === null) return undefined;
  try {
    return parseDepthSetting(typeof raw === 'number' ? raw : String(raw));
  } catch {
    return undefined;
  }
}

function safeEffort(raw: unknown): SessionRecord['reasoningEffort'] {
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed = parseEffortSetting(raw);
    return parsed === 'off' ? undefined : parsed;
  } catch {
    return undefined;
  }
}

function safeMode(raw: unknown, fallback: PermissionMode): PermissionMode {
  if (typeof raw !== 'string') return fallback;
  try {
    return normalizePermissionMode(raw);
  } catch {
    return fallback;
  }
}

function trailingInt(id: unknown): number {
  return Number(/(\d+)$/.exec(String(id ?? ''))?.[1] ?? 0);
}

export function buildEngineArchiveFromRecord(
  record: SessionRecord,
  energyLedger?: EngineEnergyLedger | null,
): SessionArchiveData {
  const blackboard = structuredClone(record.blackboard);
  const root = blackboard.entries.find(entry => entry.type === 'root_intent');
  const passed: SurfaceOutput[] = [];
  const seenMessages = new Map<string, number>();
  let surfSeq = 0;

  if (record.graph) {
    for (const id of record.graph.nodeOrder) {
      const node = record.graph.nodes[id];
      if (!node) continue;
      for (const surface of node.surfaces) {
        // Older recordings timestamped the turn separately from its graph surface.
        seenMessages.set(surface.message, (seenMessages.get(surface.message) ?? 0) + 1);
        surfSeq += 1;
        passed.push({
          id: `surf_${surfSeq}`,
          thoughtId: node.id,
          baseEpoch: node.baseEpoch,
          epoch: surface.epoch,
          message: surface.message,
          confidence: 1,
          tags: [],
          urgency: surface.urgency === 'milestone' || surface.urgency === 'stream_chunk' ? surface.urgency : 'final',
          supersedesPrevious: false,
          timestamp: surface.timestamp,
        });
      }
    }
  }
  for (const turn of record.turns) {
    if (turn.kind !== 'surface') continue;
    const remaining = seenMessages.get(turn.text) ?? 0;
    if (remaining) {
      seenMessages.set(turn.text, remaining - 1);
      continue;
    }
    surfSeq += 1;
    passed.push({
      id: `surf_${surfSeq}`,
      thoughtId: 'restored',
      baseEpoch: Math.max(1, blackboard.epoch),
      epoch: Math.max(1, blackboard.epoch),
      message: turn.text,
      confidence: 1,
      tags: [],
      urgency: 'final',
      supersedesPrevious: false,
      timestamp: turn.timestamp,
    });
  }
  passed.sort((a, b) => a.timestamp - b.timestamp);

  let thoughtSeq = 0;
  let dispatchSeq = 0;
  let assetSeq = 0;
  const scan = (id: unknown): void => {
    if (typeof id !== 'string') return;
    if (/^T\d+$/.test(id)) thoughtSeq = Math.max(thoughtSeq, trailingInt(id));
    if (/^D\d+$/.test(id)) dispatchSeq = Math.max(dispatchSeq, trailingInt(id));
    if (/^asset_\d+$/.test(id)) assetSeq = Math.max(assetSeq, trailingInt(id));
  };
  for (const entry of blackboard.entries) {
    scan(entry.createdBy);
    entry.assets?.forEach(asset => scan(asset.id));
  }
  if (record.graph) {
    for (const id of record.graph.nodeOrder) {
      scan(id);
      const node = record.graph.nodes[id];
      if (!node) continue;
      scan(node.parentId);
      scan(node.relayFromThoughtId);
      for (const tool of node.tools) scan(tool.dispatchId);
    }
  }

  const unlimitedEnergy = record.depth === undefined || record.depth === 'unlimited';
  const ledger: EngineEnergyLedger = energyLedger ? structuredClone(energyLedger) : {
    unlimitedEnergy,
    cThink: 10,
    eMin: 10,
    maxSessionEnergy: null,
    totalEnergyInjected: 0,
    remainingSessionBudget: null,
    resonanceEnergyPool: 120,
    resonanceEnergyUsed: 0,
  };

  return {
    format: 'allmind-session-archive',
    formatVersion: 1,
    exportedAt: new Date(record.updatedAt || Date.now()).toISOString(),
    session: {
      id: record.id,
      title: record.title,
      mode: 'live',
      protocol: record.protocol,
      model: record.model,
      reasoningEffort: record.reasoningEffort ?? 'off',
      workspaceRoot: record.workspaceRoot,
      gitBranch: record.gitBranch ?? undefined,
      depth: typeof record.depth === 'string' && record.depth !== 'unlimited' ? record.depth : undefined,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      rootIntentId: root?.id ?? null,
      epoch: Math.max(1, blackboard.epoch),
    },
    energyLedger: ledger,
    blackboard,
    surfaces: { seq: surfSeq, passed, blocked: [] },
    disallowedSurfaces: [],
    traces: [],
    workspaceDocs: [],
    counters: {
      thoughtSeq,
      dispatchSeq,
      assetSeq,
      monotonicSeq: blackboard.entries.length + passed.length,
    },
  };
}

function restoreNodeFromJsonl(
  rows: JsonRow[],
  manifestNode: JsonRow | undefined,
  fallbackId: string,
  fallbackTimestamp: number,
): RecordedFiberNode {
  const metaRow = rows.find(row => row.type === 'node_meta') ?? {};
  const meta = { ...(manifestNode ?? {}), ...metaRow };
  const id = str(meta.id) ?? fallbackId;
  const usage = (meta.usage && typeof meta.usage === 'object' ? meta.usage : {}) as JsonRow;
  const steps: RecordedNodeStep[] = [];
  const tools: RecordedNodeToolEvent[] = [];
  const surfaces: RecordedFiberNode['surfaces'] = [];
  let messagesSnapshot: unknown[] | undefined;

  for (const row of rows) {
    if (row.type === 'step') {
      const stepUsage = (row.usage && typeof row.usage === 'object' ? row.usage : {}) as JsonRow;
      steps.push({
        step: num(row.step) ?? steps.length + 1,
        maxSteps: num(row.maxSteps) ?? num(meta.maxSteps) ?? 1,
        timestamp: num(row.timestamp) ?? fallbackTimestamp,
        epoch: num(row.epoch) ?? num(meta.baseEpoch) ?? 1,
        ...(num(row.energy) !== undefined ? { energy: num(row.energy) } : {}),
        model: str(row.model) ?? 'unknown',
        messageCount: num(row.messageCount) ?? 0,
        inputTokens: num(stepUsage.inputTokens) ?? num(row.inputTokens) ?? 0,
        cachedInputTokens: num(stepUsage.cachedInputTokens) ?? num(row.cachedInputTokens) ?? 0,
        outputTokens: num(stepUsage.outputTokens) ?? num(row.outputTokens) ?? 0,
        reasoningTokens: num(stepUsage.reasoningTokens) ?? num(row.reasoningTokens) ?? 0,
        durationMs: num(row.durationMs) ?? 0,
        ttftMs: row.ttftMs === null ? null : (num(row.ttftMs) ?? null),
        ...(str(row.reasoning) ? { reasoning: str(row.reasoning) } : {}),
        ...(str(row.content) ? { content: str(row.content) } : {}),
        ...(Array.isArray(row.toolCalls) ? { toolCalls: row.toolCalls as RecordedNodeStep['toolCalls'] } : {}),
        ...(str(row.error) ? { error: str(row.error) } : {}),
      });
    } else if (row.type === 'tool') {
      tools.push({
        timestamp: num(row.timestamp) ?? fallbackTimestamp,
        epoch: num(row.epoch) ?? num(meta.baseEpoch) ?? 1,
        ...(str(row.dispatchId) ? { dispatchId: str(row.dispatchId) } : {}),
        toolName: str(row.toolName) ?? 'tool',
        ...(row.args && typeof row.args === 'object' && !Array.isArray(row.args)
          ? { args: structuredClone(row.args as Record<string, unknown>) }
          : {}),
        ...(bool(row.ok) !== undefined ? { ok: bool(row.ok) } : {}),
        ...(num(row.durationMs) !== undefined ? { durationMs: num(row.durationMs) } : {}),
        ...(str(row.outputPreview) ? { outputPreview: str(row.outputPreview) } : {}),
        ...(str(row.dedupMode) ? { dedupMode: str(row.dedupMode) } : {}),
      });
    } else if (row.type === 'surface') {
      surfaces.push({
        timestamp: num(row.timestamp) ?? fallbackTimestamp,
        epoch: num(row.epoch) ?? num(meta.latestEpoch) ?? 1,
        urgency: str(row.urgency) ?? 'final',
        message: str(row.message) ?? '',
      });
    } else if (row.type === 'transcript' && Array.isArray(row.messages)) {
      messagesSnapshot = structuredClone(row.messages);
    }
  }

  return {
    id,
    ...(str(meta.role) ? { role: str(meta.role) } : {}),
    ...(str(meta.provider) ? { provider: str(meta.provider) } : {}),
    ...(parseConstraints(meta.constraints) ? { constraints: parseConstraints(meta.constraints) } : {}),
    ...(parseOriginKind(meta.originKind) ? { originKind: parseOriginKind(meta.originKind) } : {}),
    ...(parsePriority(meta.priority) ? { priority: parsePriority(meta.priority) } : {}),
    ...(num(meta.relayDepth) !== undefined ? { relayDepth: num(meta.relayDepth) } : {}),
    ...(str(meta.relayFromThoughtId) ? { relayFromThoughtId: str(meta.relayFromThoughtId) } : {}),
    ...(str(meta.onResultFocus) ? { onResultFocus: str(meta.onResultFocus) } : {}),
    ...(Array.isArray(meta.completedRelayTools) ? { completedRelayTools: stringList(meta.completedRelayTools) } : {}),
    parentId: str(meta.parentId) ?? null,
    ...(str(meta.forkedFromId) ? { forkedFromId: str(meta.forkedFromId) } : {}),
    ...(str(meta.forkReason) ? { forkReason: str(meta.forkReason) } : {}),
    ...(str(meta.rootIntentId) ? { rootIntentId: str(meta.rootIntentId) } : {}),
    isMainline: bool(meta.isMainline) ?? (str(meta.parentId) === undefined),
    baseEpoch: num(meta.baseEpoch) ?? 1,
    latestEpoch: num(meta.latestEpoch) ?? num(meta.baseEpoch) ?? 1,
    status: parseStatus(meta.status),
    focusPrompt: str(meta.focusPrompt) ?? '',
    contextTags: stringList(meta.contextTags),
    ...(num(meta.initialEnergy) !== undefined ? { initialEnergy: num(meta.initialEnergy) } : {}),
    ...(num(meta.energy) !== undefined ? { energy: num(meta.energy) } : {}),
    ...(bool(meta.unlimitedEnergy) !== undefined ? { unlimitedEnergy: bool(meta.unlimitedEnergy) } : {}),
    createdAt: num(meta.createdAt) ?? fallbackTimestamp,
    updatedAt: num(meta.updatedAt) ?? fallbackTimestamp,
    ...(num(meta.endedAt) !== undefined ? { endedAt: num(meta.endedAt) } : {}),
    ...(str(meta.endSummary) ? { endSummary: str(meta.endSummary) } : {}),
    maxSteps: num(meta.maxSteps) ?? 1,
    stepsExecuted: num(meta.stepsExecuted) ?? steps.length,
    totalInputTokens: num(usage.inputTokens) ?? num(meta.totalInputTokens) ?? 0,
    totalCachedInputTokens: num(usage.cachedInputTokens) ?? num(meta.totalCachedInputTokens) ?? 0,
    totalOutputTokens: num(usage.outputTokens) ?? num(meta.totalOutputTokens) ?? 0,
    totalReasoningTokens: num(usage.reasoningTokens) ?? num(meta.totalReasoningTokens) ?? 0,
    steps,
    tools,
    boardEntryIds: stringList(meta.boardEntryIds),
    surfaces,
    ...(messagesSnapshot ? { messagesSnapshot } : {}),
  };
}

function decodeAllmindRecord(
  files: Map<string, Buffer>,
  engineArchive: SessionArchiveData,
  options: ImportArchiveOptions,
): SessionRecord {
  const manifestBytes = files.get('manifest.json');
  const manifest = manifestBytes ? parseJsonObject(manifestBytes.toString('utf8'), 'manifest.json') : {};
  const sessionMeta = (manifest.session && typeof manifest.session === 'object' ? manifest.session : {}) as JsonRow;
  const mainRows = parseJsonlFile(files, 'main.jsonl');
  const headerRow = mainRows.find(row => row.type === 'session_header') ?? {};
  const boardRows = parseJsonlFile(files, 'blackboard.jsonl');
  // The root intent has its own ID and does not consume a bb_N sequence number.
  const boardMeta = manifest.blackboard as JsonRow | undefined;
  let seq = num(boardMeta?.seq) ?? 0;
  // Flux restores flattened board rows with the ZIP envelope still attached.
  for (const entry of engineArchive.blackboard.entries) {
    if (/^bb_\d+$/.test(entry.id)) seq = Math.max(seq, trailingInt(entry.id));
    const row = entry as unknown as JsonRow;
    delete row.entryType;
    delete row.superseded;
    delete row.isoTime;
  }
  engineArchive.blackboard.seq = seq;

  const createdAt = num(sessionMeta.createdAt) ?? num(headerRow.createdAt) ?? engineArchive.session.createdAt ?? Date.now();
  const updatedAt = num(sessionMeta.updatedAt) ?? num(headerRow.updatedAt) ?? engineArchive.session.updatedAt ?? createdAt;

  const turns: SessionTurnRecord[] = [];
  for (const row of mainRows) {
    const kind = row.type;
    if (kind !== 'user' && kind !== 'surface' && kind !== 'tool' && kind !== 'diff') continue;
    const text = str(row.text) ?? str(row.content) ?? str(row.message) ?? '';
    turns.push({
      timestamp: num(row.timestamp) ?? createdAt,
      kind,
      text,
      ...(row.meta && typeof row.meta === 'object' && !Array.isArray(row.meta)
        ? { meta: structuredClone(row.meta as Record<string, unknown>) }
        : {}),
    });
  }

  const boardEvents: RecordedBoardEvent[] = [];
  for (const row of boardRows) {
    if (row.type !== 'board_event') continue;
    const action = row.action === 'supersede' ? 'supersede' : 'write';
    boardEvents.push({
      timestamp: num(row.timestamp) ?? createdAt,
      epoch: num(row.epoch) ?? 1,
      action,
      entryId: str(row.entryId) ?? '',
      ...(str(row.entryType) ? { entryType: str(row.entryType) } : {}),
      ...(str(row.actor) ? { actor: str(row.actor) } : {}),
      ...(str(row.reason) ? { reason: str(row.reason) } : {}),
      summary: str(row.summary) ?? '',
    });
  }

  const topology = (manifest.topology && typeof manifest.topology === 'object' ? manifest.topology : {}) as JsonRow;
  const manifestNodes = Array.isArray(topology.nodes)
    ? topology.nodes.filter((item): item is JsonRow => Boolean(item && typeof item === 'object'))
    : [];
  const manifestByFile = new Map<string, JsonRow>();
  const orderedNodeFiles: string[] = [];
  for (const node of manifestNodes) {
    const file = str(node.file);
    if (file && files.has(file)) {
      manifestByFile.set(file, node);
      if (!orderedNodeFiles.includes(file)) orderedNodeFiles.push(file);
    }
  }
  for (const file of [...files.keys()].sort()) {
    if (/^nodes\/[^/]+\.jsonl$/.test(file) && !orderedNodeFiles.includes(file)) {
      orderedNodeFiles.push(file);
    }
  }

  const nodes: Record<string, RecordedFiberNode> = Object.create(null);
  const nodeOrder: string[] = [];
  for (const file of orderedNodeFiles) {
    const rows = parseJsonlFile(files, file);
    const fallbackId = file.replace(/^nodes\/\d+-|\.jsonl$/g, '');
    const node = restoreNodeFromJsonl(rows, manifestByFile.get(file), fallbackId, createdAt);
    if (nodes[node.id]) throw new Error(`Duplicate archive node ID: ${node.id}`);
    nodeOrder.push(node.id);
    nodes[node.id] = node;
  }

  const telemetry = manifest.telemetry && typeof manifest.telemetry === 'object' && !Array.isArray(manifest.telemetry)
    ? structuredClone(manifest.telemetry as SessionTelemetrySnapshot)
    : undefined;
  const depth = safeDepth(sessionMeta.depth ?? headerRow.depth ?? engineArchive.session.depth);
  const effort = safeEffort(sessionMeta.reasoningEffort ?? headerRow.reasoningEffort ?? engineArchive.session.reasoningEffort);

  return {
    version: 1,
    id: sanitizeSessionId(sessionMeta.id ?? headerRow.id ?? engineArchive.session.id, createdAt),
    title: str(sessionMeta.title) ?? str(headerRow.title) ?? engineArchive.session.title ?? 'Imported session',
    workspaceRoot: options.workspaceRoot ?? str(sessionMeta.workspaceRoot) ?? str(headerRow.workspaceRoot) ?? process.cwd(),
    gitBranch: options.gitBranch !== undefined
      ? options.gitBranch
      : (str(sessionMeta.gitBranch) ?? str(headerRow.gitBranch) ?? engineArchive.session.gitBranch ?? null),
    createdAt,
    updatedAt,
    provider: str(sessionMeta.provider) ?? str(headerRow.provider) ?? options.defaultProvider ?? 'imported',
    protocol: parseProtocolOrDefault(
      sessionMeta.protocol ?? headerRow.protocol ?? engineArchive.session.protocol,
      options.defaultProtocol ?? 'openai-responses',
    ),
    model: str(sessionMeta.model) ?? str(headerRow.model) ?? engineArchive.session.model ?? options.defaultModel ?? 'unknown',
    ...(effort ? { reasoningEffort: effort } : {}),
    mode: safeMode(sessionMeta.mode ?? headerRow.mode, options.defaultMode ?? 'workspace-write'),
    ...(depth !== undefined ? { depth } : {}),
    turns,
    blackboard: structuredClone(engineArchive.blackboard),
    ...(telemetry ? { telemetry } : {}),
    graph: { nodes, nodeOrder, boardEvents },
  };
}

function decodeFluxMindRecord(
  engineArchive: SessionArchiveData,
  options: ImportArchiveOptions,
): SessionRecord {
  const recorder = new SessionGraphRecorder();
  for (const event of engineArchive.traces) recorder.onTrace(event);
  for (const output of engineArchive.surfaces.passed) recorder.onSurface(output);
  const graph = recorder.exportSnapshot();

  const turns: SessionTurnRecord[] = [
    ...engineArchive.blackboard.entries
      .filter(entry => entry.type === 'root_intent' || entry.type === 'user_impulse')
      .map(entry => ({
        timestamp: entry.timestamp,
        kind: 'user' as const,
        text: entry.content,
      })),
    ...engineArchive.surfaces.passed.map(output => ({
      timestamp: output.timestamp,
      kind: 'surface' as const,
      text: output.message,
    })),
  ].sort((a, b) => a.timestamp - b.timestamp);

  const createdAt = engineArchive.session.createdAt || Date.now();
  const updatedAt = engineArchive.session.updatedAt || createdAt;
  const depth = safeDepth(engineArchive.session.depth)
    ?? (engineArchive.energyLedger.unlimitedEnergy ? 'unlimited' : undefined);
  const effort = safeEffort(engineArchive.session.reasoningEffort);

  return {
    version: 1,
    id: sanitizeSessionId(engineArchive.session.id, createdAt),
    title: engineArchive.session.title || 'Imported Flux session',
    workspaceRoot: options.workspaceRoot ?? engineArchive.session.workspaceRoot ?? process.cwd(),
    gitBranch: options.gitBranch !== undefined
      ? options.gitBranch
      : (engineArchive.session.gitBranch ?? null),
    createdAt,
    updatedAt,
    provider: options.defaultProvider ?? 'flux-mind',
    protocol: parseProtocolOrDefault(engineArchive.session.protocol, options.defaultProtocol ?? 'openai-responses'),
    model: engineArchive.session.model ?? options.defaultModel ?? 'unknown',
    ...(effort ? { reasoningEffort: effort } : {}),
    mode: options.defaultMode ?? 'workspace-write',
    ...(depth !== undefined ? { depth } : {}),
    turns,
    blackboard: structuredClone(engineArchive.blackboard),
    graph,
  };
}

function decodeAssets(files: Map<string, Buffer>): ArchiveAssetBlob[] {
  const manifest = parseJsonObject(files.get('manifest.json')?.toString('utf8') ?? '{}', 'manifest.json');
  const byFile = new Map<string, JsonRow>();
  if (Array.isArray(manifest.assets)) {
    for (const row of manifest.assets) {
      if (typeof row?.file === 'string') byFile.set(row.file, row);
    }
  }
  const blobs = new Map<string, ArchiveAssetBlob>();
  for (const [file, bytes] of files) {
    if (!file.startsWith('assets/') && !byFile.has(file)) continue;
    const inspected = inspectMediaBuffer(bytes);
    if (!inspected || bytes.length > maxBytesForMediaKind(inspected.kind)) throw new Error(`Invalid or oversized archive image, PDF or audio: ${file}`);
    const row = byFile.get(file);
    const rawId = str(row?.id) ?? path.parse(file).name;
    const id = matchesAssetKind(rawId, inspected.kind) ? rawId : mediaAssetId(inspected.kind, bytes);
    if (blobs.has(id)) throw new Error(`Duplicate archive asset: ${id}`);
    blobs.set(id, {
      asset: { id, kind: inspected.kind, mimeType: inspected.mimeType, label: str(row?.label), byteLength: bytes.length },
      ext: inspected.ext, bytes,
    });
  }
  return [...blobs.values()];
}

export function decodeSessionZipBuffer(
  zipBuffer: Buffer | Uint8Array,
  options: ImportArchiveOptions = {},
): ImportedSessionArchive {
  // Flux limits the entire ZIP to 32 MiB. Keep that bound on engine data
  // while allowing multiple turns of separately validated attachments.
  const files = readZipBuffer(zipBuffer, { maxTotalBytes: 32 * 1024 * 1024 + zipBuffer.byteLength });
  const assetBlobs = decodeAssets(files);
  const engineArchive = decodeSessionArchiveZip(assetBlobs.length
    ? createZipArchive([...files].filter(([file]) => !file.startsWith('assets/')).map(([path, data]) => ({ path, data })))
    : zipBuffer);
  const record = engineArchive.format === 'allmind-session-archive'
    ? decodeAllmindRecord(files, engineArchive, options)
    : decodeFluxMindRecord(engineArchive, options);
  if (assetBlobs.length) record.assets = assetBlobs.map(blob => blob.asset);
  engineArchive.session.id = record.id;
  return {
    assetBlobs,
    format: engineArchive.format,
    record,
    engineArchive,
    nodeCount: record.graph?.nodeOrder.length ?? 0,
    boardEntryCount: record.blackboard.entries.length,
  };
}

export async function importSessionZipFile(
  zipPath: string,
  options: ImportArchiveOptions = {},
): Promise<ImportedSessionArchive> {
  const resolved = path.resolve(options.workspaceRoot ?? process.cwd(), zipPath);
  const bytes = await fs.readFile(resolved);
  return decodeSessionZipBuffer(bytes, options);
}

const OFFLINE_NOOP_PROVIDER: LLMProvider = {
  name: 'offline-inspector',
  async inferStep() {
    return { content: '', toolCalls: [] };
  },
};

export function renderOfflineArchiveInspection(
  imported: ImportedSessionArchive,
  options: {
    tab?: InspectorTab;
    width?: number;
    maxRows?: number;
    useColor?: boolean;
  } = {},
): string {
  const { record, engineArchive } = imported;
  const engine = new FluxEngine({
    provider: OFFLINE_NOOP_PROVIDER,
    unlimitedEnergy: engineArchive.energyLedger.unlimitedEnergy,
    maxSessionEnergy: engineArchive.energyLedger.maxSessionEnergy,
    quiet: true,
    traceFilePath: null,
  });
  try {
    engine.importSession(engineArchive);
    const snapshot = engine.getSnapshot('live');
    const graph: SessionGraphSnapshot = record.graph ?? { nodes: {}, nodeOrder: [], boardEvents: [] };
    const telemetry: SessionTelemetrySnapshot = record.telemetry ?? {
      questionCount: record.turns.filter(turn => turn.kind === 'user').length,
      generationCount: graph.nodeOrder.reduce((sum, id) => sum + (graph.nodes[id]?.steps.length ?? 0), 0),
      contextWindowTokens: defaultContextWindowForModel(record.model),
      latestContextTokens: 0,
      cumUncachedInputTokens: 0,
      cumCachedInputTokens: 0,
      cumOutputTokens: 0,
      cumReasoningTokens: 0,
      cumContentToolTokens: 0,
      activeCall: null,
      lastCall: null,
      currentTurn: null,
    };
    const state = new FluxInspectorState();
    state.openTab(options.tab ?? 'topo');
    const rendered = renderInspectorDrawer({
      state,
      snapshot,
      graph,
      telemetry,
      depth: record.depth,
      width: Math.max(60, options.width ?? 88),
      maxRows: Math.max(8, options.maxRows ?? 18),
      useColor: options.useColor ?? false,
    });
    const summary = [
      `Archive  ${imported.format} · session ${record.id}`,
      `Title    ${record.title}`,
      `Runtime  ${record.provider}/${record.model} (${record.protocol}) · E${snapshot.epoch} · ${imported.nodeCount} nodes · ${imported.boardEntryCount} board entries`,
    ].join('\n');
    return `${summary}\n${rendered.text}`;
  } finally {
    engine.dispose();
  }
}
