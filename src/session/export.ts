import fs from 'node:fs/promises';
import path from 'node:path';
import { matchesAssetKind, type AssetStore } from './assets.js';
import { extForMediaMime } from '../media/media.js';
import type { AssetRef, EngineEnergyLedger } from 'flux-mind';
import type { RecordedFiberNode, SessionRecord } from '../types.js';
import { createZipArchive, type ZipInputEntry } from '../utils/zip.js';

export type ArchiveAssetBlob = { asset: AssetRef; ext: string; bytes: Buffer };

interface ArchiveOptions {
  energyLedger?: EngineEnergyLedger | null;
  assetStore?: AssetStore;
  assetBlobs?: readonly ArchiveAssetBlob[];
}

function collectAssets(record: SessionRecord): AssetRef[] {
  const collected = new Map<string, AssetRef>();
  function collect(items: unknown) {
    if (!Array.isArray(items)) return;
    for (const asset of items) {
      if (asset && matchesAssetKind(asset.id, asset.kind) && !collected.has(asset.id)) collected.set(asset.id, asset);
    }
  }
  collect(record.assets);
  for (const entry of record.blackboard.entries) collect(entry.assets);
  for (const turn of record.turns) collect(turn.meta?.assets);
  return [...collected.values()];
}

export interface SessionExportResult {
  zipPath: string;
  byteLength: number;
  nodeCount: number;
  files: string[];
}

function toJsonl(items: readonly unknown[]): string {
  return items.map(item => JSON.stringify(item)).join('\n') + (items.length ? '\n' : '');
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'node';
}

function synthesizeLegacyNodes(record: SessionRecord): RecordedFiberNode[] {
  const byCreator = new Map<string, RecordedFiberNode>();
  const ensure = (id: string, isMainline: boolean): RecordedFiberNode => {
    let node = byCreator.get(id);
    if (!node) {
      node = {
        id,
        parentId: null,
        isMainline,
        baseEpoch: 1,
        latestEpoch: record.blackboard.epoch,
        status: 'dead',
        focusPrompt: record.title,
        contextTags: [],
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        maxSteps: 16,
        stepsExecuted: 0,
        totalInputTokens: 0,
        totalCachedInputTokens: 0,
        totalOutputTokens: 0,
        totalReasoningTokens: 0,
        steps: [],
        tools: [],
        boardEntryIds: [],
        surfaces: [],
      };
      byCreator.set(id, node);
    }
    return node;
  };

  for (const entry of record.blackboard.entries) {
    if (!entry.createdBy || entry.createdBy === 'user' || entry.createdBy === 'system') continue;
    const node = ensure(entry.createdBy, byCreator.size === 0);
    node.boardEntryIds.push(entry.id);
    node.latestEpoch = Math.max(node.latestEpoch, entry.epoch);
  }
  if (byCreator.size === 0) {
    const main = ensure('mainline', true);
    for (const turn of record.turns) {
      if (turn.kind === 'surface') {
        main.surfaces.push({
          timestamp: turn.timestamp,
          epoch: record.blackboard.epoch,
          urgency: 'final',
          message: turn.text,
        });
      }
    }
  }
  return [...byCreator.values()];
}

function buildNodeJsonl(node: RecordedFiberNode): string {
  const lines: unknown[] = [{
    type: 'node_meta',
    id: node.id,
    role: node.role ?? null,
    provider: node.provider ?? null,
    constraints: node.constraints ?? null,
    originKind: node.originKind ?? null,
    priority: node.priority ?? null,
    relayDepth: node.relayDepth ?? 0,
    relayFromThoughtId: node.relayFromThoughtId ?? null,
    onResultFocus: node.onResultFocus ?? null,
    completedRelayTools: node.completedRelayTools ?? [],
    isMainline: node.isMainline,
    parentId: node.parentId,
    forkedFromId: node.forkedFromId ?? null,
    forkReason: node.forkReason ?? null,
    rootIntentId: node.rootIntentId ?? null,
    baseEpoch: node.baseEpoch,
    latestEpoch: node.latestEpoch,
    status: node.status,
    focusPrompt: node.focusPrompt,
    contextTags: node.contextTags,
    initialEnergy: node.initialEnergy ?? null,
    energy: node.energy ?? null,
    unlimitedEnergy: node.unlimitedEnergy ?? null,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    endedAt: node.endedAt ?? null,
    endSummary: node.endSummary ?? null,
    stepsExecuted: node.stepsExecuted,
    maxSteps: node.maxSteps,
    boardEntryIds: node.boardEntryIds,
    usage: {
      inputTokens: node.totalInputTokens,
      cachedInputTokens: node.totalCachedInputTokens,
      outputTokens: node.totalOutputTokens,
      reasoningTokens: node.totalReasoningTokens,
    },
  }];

  const timeline: Array<{ timestamp: number; order: number; payload: unknown }> = [];
  let seq = 0;
  for (const step of node.steps) {
    timeline.push({
      timestamp: step.timestamp,
      order: seq++,
      payload: {
        type: 'step',
        step: step.step,
        maxSteps: step.maxSteps,
        timestamp: step.timestamp,
        isoTime: new Date(step.timestamp).toISOString(),
        epoch: step.epoch,
        energy: step.energy ?? null,
        model: step.model,
        messageCount: step.messageCount,
        durationMs: step.durationMs,
        ttftMs: step.ttftMs,
        usage: {
          inputTokens: step.inputTokens,
          cachedInputTokens: step.cachedInputTokens,
          outputTokens: step.outputTokens,
          reasoningTokens: step.reasoningTokens,
        },
        ...(step.reasoning ? { reasoning: step.reasoning } : {}),
        ...(step.content ? { content: step.content } : {}),
        ...(step.toolCalls?.length ? { toolCalls: step.toolCalls } : {}),
        ...(step.error ? { error: step.error } : {}),
      },
    });
  }
  for (const tool of node.tools) {
    timeline.push({
      timestamp: tool.timestamp,
      order: seq++,
      payload: {
        type: 'tool',
        timestamp: tool.timestamp,
        isoTime: new Date(tool.timestamp).toISOString(),
        epoch: tool.epoch,
        dispatchId: tool.dispatchId ?? null,
        toolName: tool.toolName,
        ...(tool.args ? { args: tool.args } : {}),
        ok: tool.ok ?? null,
        durationMs: tool.durationMs ?? null,
        ...(tool.dedupMode ? { dedupMode: tool.dedupMode } : {}),
        ...(tool.outputPreview ? { outputPreview: tool.outputPreview } : {}),
      },
    });
  }
  for (const surface of node.surfaces) {
    timeline.push({
      timestamp: surface.timestamp,
      order: seq++,
      payload: {
        type: 'surface',
        timestamp: surface.timestamp,
        isoTime: new Date(surface.timestamp).toISOString(),
        epoch: surface.epoch,
        urgency: surface.urgency,
        message: surface.message,
      },
    });
  }
  timeline.sort((a, b) => a.timestamp - b.timestamp || a.order - b.order);
  for (const item of timeline) lines.push(item.payload);

  if (node.messagesSnapshot?.length) {
    lines.push({
      type: 'transcript',
      messageCount: node.messagesSnapshot.length,
      messages: node.messagesSnapshot,
    });
  }
  return toJsonl(lines);
}

export function buildSessionZipEntries(
  record: SessionRecord,
  extra?: ArchiveOptions,
): { entries: ZipInputEntry[]; nodeCount: number } {
  const mtime = new Date(record.updatedAt || Date.now());
  const mainLines: unknown[] = [{
    type: 'session_header',
    id: record.id,
    title: record.title,
    workspaceRoot: record.workspaceRoot,
    gitBranch: record.gitBranch,
    provider: record.provider,
    protocol: record.protocol,
    model: record.model,
    reasoningEffort: record.reasoningEffort ?? 'off',
    mode: record.mode,
    depth: record.depth ?? 'unlimited',
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }];
  for (const turn of record.turns) {
    mainLines.push({
      type: turn.kind,
      timestamp: turn.timestamp,
      isoTime: new Date(turn.timestamp).toISOString(),
      text: turn.text,
      ...(turn.meta ? { meta: turn.meta } : {}),
    });
  }

  const superseded = new Set(record.blackboard.supersededIds);
  const boardLines: unknown[] = [];
  for (const ev of record.graph?.boardEvents ?? []) {
    boardLines.push({
      type: 'board_event',
      ...ev,
      isoTime: new Date(ev.timestamp).toISOString(),
    });
  }
  for (const entry of record.blackboard.entries) {
    const { type: entryType, ...rest } = entry;
    boardLines.push({
      type: 'board_entry',
      entryType,
      superseded: superseded.has(entry.id),
      ...rest,
      isoTime: new Date(entry.timestamp).toISOString(),
    });
  }

  const orderedNodes = record.graph?.nodeOrder.length
    ? record.graph.nodeOrder.map(id => record.graph!.nodes[id]).filter((n): n is RecordedFiberNode => Boolean(n))
    : synthesizeLegacyNodes(record);

  const nodeEntries: ZipInputEntry[] = [];
  const topologyNodes = orderedNodes.map((node, index) => {
    const indexPrefix = String(index + 1).padStart(2, '0');
    const suffix = node.role ? `-${sanitizeSegment(node.role)}` : node.isMainline ? '-mainline' : '';
    const file = `nodes/${indexPrefix}-${sanitizeSegment(node.id)}${suffix}.jsonl`;
    nodeEntries.push({ path: file, data: buildNodeJsonl(node), mtime });
    return {
      id: node.id,
      file,
      role: node.role ?? null,
      provider: node.provider ?? null,
      constraints: node.constraints ?? null,
      originKind: node.originKind ?? null,
      priority: node.priority ?? null,
      relayDepth: node.relayDepth ?? 0,
      relayFromThoughtId: node.relayFromThoughtId ?? null,
      isMainline: node.isMainline,
      parentId: node.parentId,
      forkedFromId: node.forkedFromId ?? null,
      forkReason: node.forkReason ?? null,
      status: node.status,
      baseEpoch: node.baseEpoch,
      latestEpoch: node.latestEpoch,
      stepsExecuted: node.stepsExecuted,
      maxSteps: node.maxSteps,
      totalInputTokens: node.totalInputTokens,
      totalCachedInputTokens: node.totalCachedInputTokens,
      totalOutputTokens: node.totalOutputTokens,
      totalReasoningTokens: node.totalReasoningTokens,
      focusPrompt: node.focusPrompt,
    };
  });

  const assets = (extra?.assetBlobs ?? []).map(({ asset, ext, bytes }) => {
    if (!matchesAssetKind(asset.id, asset.kind) || extForMediaMime(asset.mimeType) !== ext) throw new Error('Invalid archive asset reference');
    const file = `assets/${asset.id}.${ext}`;
    nodeEntries.push({ path: file, data: bytes, mtime });
    return { ...asset, file };
  });
  const manifest = {
    ...(assets.length ? { assets } : {}),
    format: 'allmind-session-archive',
    formatVersion: 1,
    exportedAt: new Date().toISOString(),
    session: {
      id: record.id,
      title: record.title,
      workspaceRoot: record.workspaceRoot,
      gitBranch: record.gitBranch,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      provider: record.provider,
      protocol: record.protocol,
      model: record.model,
      reasoningEffort: record.reasoningEffort ?? 'off',
      mode: record.mode,
      depth: record.depth ?? 'unlimited',
      turnCount: record.turns.length,
    },
    blackboard: {
      epoch: record.blackboard.epoch,
      seq: record.blackboard.seq,
      supersededIds: record.blackboard.supersededIds,
    },
    telemetry: record.telemetry ?? null,
    energyLedger: extra?.energyLedger ?? null,
    topology: {
      totalNodes: topologyNodes.length,
      mainlineNodeIds: topologyNodes.filter(n => n.isMainline).map(n => n.id),
      nodes: topologyNodes,
    },
  };

  const entries: ZipInputEntry[] = [
    { path: 'manifest.json', data: JSON.stringify(manifest, null, 2) + '\n', mtime },
    { path: 'main.jsonl', data: toJsonl(mainLines), mtime },
    { path: 'blackboard.jsonl', data: toJsonl(boardLines), mtime },
    ...nodeEntries,
  ];
  return { entries, nodeCount: topologyNodes.length };
}

export async function exportSessionZip(
  record: SessionRecord,
  options?: ArchiveOptions & { outputPath?: string; defaultDir?: string },
): Promise<SessionExportResult> {
  const defaultFilename = `allmind-session-${record.id}.zip`;
  let targetPath = options?.outputPath
    ? path.resolve(options.defaultDir ?? record.workspaceRoot, options.outputPath)
    : path.join(options?.defaultDir ?? record.workspaceRoot, defaultFilename);

  try {
    const stat = await fs.stat(targetPath);
    if (stat.isDirectory()) targetPath = path.join(targetPath, defaultFilename);
  } catch {
    // Path does not exist yet.
  }
  if (!targetPath.toLowerCase().endsWith('.zip')) targetPath += '.zip';

  const blobs = new Map(options?.assetBlobs?.map(blob => [blob.asset.id, blob]));
  if (options?.assetStore) {
    for (const asset of collectAssets(record)) {
      if (blobs.has(asset.id)) continue;
      const found = await options.assetStore.readAssetBytes(asset.id);
      if (found) blobs.set(asset.id, { asset: found.info.asset, ext: found.info.ext, bytes: found.bytes });
    }
  }
  const { entries, nodeCount } = buildSessionZipEntries(record, { ...options, assetBlobs: [...blobs.values()] });
  const zipBuffer = createZipArchive(entries);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, zipBuffer);
  return {
    zipPath: targetPath,
    byteLength: zipBuffer.length,
    nodeCount,
    files: entries.map(entry => entry.path),
  };
}
