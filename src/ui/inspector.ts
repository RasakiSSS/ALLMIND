import { DEPTH_BUDGETS, type EngineSnapshot } from 'flux-mind';
import { formatCompactTokens, formatExactInt } from '../telemetry/format.js';
import type {
  DepthSetting,
  InspectorTab,
  RecordedFiberNode,
  SessionGraphSnapshot,
  SessionTelemetrySnapshot,
} from '../types.js';
import { paint, plain } from './diff-view.js';

export const INSPECTOR_TABS: readonly InspectorTab[] = ['topo', 'node', 'board', 'stats'];

const TAB_LABELS: Record<InspectorTab, string> = {
  topo: '1 拓扑',
  node: '2 节点',
  board: '3 黑板',
  stats: '4 遥测&能量',
};

function charCells(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (
    /\p{Script=Han}|[\u3000-\u303f\uff01-\uff60]/u.test(ch)
    || code >= 0x1f300
    || ch === '⚡'
    || ch === '⏳'
  ) {
    return 2;
  }
  return 1;
}

function displayCells(text: string): number {
  const clean = plain(text);
  let total = 0;
  for (const ch of clean) total += charCells(ch);
  return total;
}

function clipCells(text: string, maxCells: number): string {
  const clean = plain(text).replace(/[\r\n\t]+/g, ' ');
  if (maxCells <= 0) return '';
  let used = 0;
  let out = '';
  for (const ch of clean) {
    const w = charCells(ch);
    if (used + w > maxCells) {
      if (maxCells >= 1 && out.length > 0) {
        while (out.length > 0 && used + 1 > maxCells) {
          const chars = [...out];
          const popped = chars.pop()!;
          used -= charCells(popped);
          out = chars.join('');
        }
        return out + '…';
      }
      return out;
    }
    out += ch;
    used += w;
  }
  return out;
}

export function formatDepthShort(depth?: DepthSetting): string {
  if (depth === undefined || depth === 'unlimited') return '∞';
  if (typeof depth === 'number') return String(depth);
  return `${depth}(${DEPTH_BUDGETS[depth]})`;
}

export class FluxInspectorState {
  open = false;
  tab: InspectorTab = 'topo';
  cursor = 0;
  selectedNodeId?: string;

  toggle(): boolean {
    this.open = !this.open;
    return this.open;
  }

  openTab(tab: InspectorTab): void {
    if (this.tab !== tab) this.cursor = 0;
    this.tab = tab;
    this.open = true;
  }

  toggleTab(tab: InspectorTab): boolean {
    if (this.open && this.tab === tab) {
      this.open = false;
      return false;
    }
    this.openTab(tab);
    return true;
  }

  nextTab(): void {
    const index = INSPECTOR_TABS.indexOf(this.tab);
    this.tab = INSPECTOR_TABS[(index + 1) % INSPECTOR_TABS.length]!;
    this.cursor = 0;
  }

  prevTab(): void {
    const index = INSPECTOR_TABS.indexOf(this.tab);
    this.tab = INSPECTOR_TABS[(index - 1 + INSPECTOR_TABS.length) % INSPECTOR_TABS.length]!;
    this.cursor = 0;
  }

  moveUp(): void {
    this.cursor = Math.max(0, this.cursor - 1);
  }

  moveDown(): void {
    this.cursor += 1;
  }
}

export function formatEnginePulseStrip(
  snapshot: EngineSnapshot,
  graph: SessionGraphSnapshot,
  depth?: DepthSetting,
): string {
  const active = snapshot.activeThoughts.length;
  const queued = snapshot.queuedThoughts.length;
  const tools = snapshot.inFlightTools.length;
  const total = Math.max(active + queued, graph.nodeOrder.length);
  const board = snapshot.blackboard.activeEntries.length;
  const ledger = snapshot.energyLedger;
  const energy = ledger.unlimitedEnergy
    ? '∞'
    : ledger.maxSessionEnergy !== null
      ? `${Math.round(ledger.remainingSessionBudget ?? 0)}/${Math.round(ledger.maxSessionEnergy)}`
      : formatDepthShort(depth);
  return `E${snapshot.epoch} · Nodes ${active}/${total}${queued ? ` (+${queued}q)` : ''}${tools ? ` · Tools ${tools}` : ''} · Board ${board} · ⚡${energy}`;
}

interface TreeRow {
  node: RecordedFiberNode;
  prefix: string;
}

function buildNodeTreeRows(graph: SessionGraphSnapshot): TreeRow[] {
  const ordered = graph.nodeOrder
    .map(id => graph.nodes[id])
    .filter((node): node is RecordedFiberNode => Boolean(node));
  const byId = new Map(ordered.map(node => [node.id, node]));
  const children = new Map<string, RecordedFiberNode[]>();
  const roots: RecordedFiberNode[] = [];

  for (const node of ordered) {
    const parentKey = node.parentId && byId.has(node.parentId)
      ? node.parentId
      : node.relayFromThoughtId && byId.has(node.relayFromThoughtId)
        ? node.relayFromThoughtId
        : node.forkedFromId && byId.has(node.forkedFromId)
          ? node.forkedFromId
          : null;
    if (!parentKey || parentKey === node.id) {
      roots.push(node);
    } else {
      const list = children.get(parentKey) ?? [];
      list.push(node);
      children.set(parentKey, list);
    }
  }

  const rows: TreeRow[] = [];
  const visited = new Set<string>();
  const visit = (node: RecordedFiberNode, indent: string, isLast: boolean, isRoot: boolean): void => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    const branch = isRoot ? '' : (isLast ? '└─ ' : '├─ ');
    rows.push({ node, prefix: indent + branch });
    const kids = children.get(node.id) ?? [];
    const nextIndent = isRoot ? '' : indent + (isLast ? '   ' : '│  ');
    kids.forEach((child, idx) => visit(child, nextIndent, idx === kids.length - 1, false));
  };

  roots.forEach((root, idx) => visit(root, '', idx === roots.length - 1, true));
  for (const node of ordered) {
    if (!visited.has(node.id)) rows.push({ node, prefix: '' });
  }
  return rows;
}

function statusGlyph(status: RecordedFiberNode['status'], useColor: boolean): string {
  switch (status) {
    case 'running': return paint('●', 32, useColor);
    case 'waiting_tool':
    case 'tool_relay': return paint('◐', 33, useColor);
    case 'waiting_join':
    case 'queued': return paint('⏳', 35, useColor);
    case 'archived':
    case 'dead': return paint('✓', 36, useColor);
    case 'killed':
    case 'error':
    case 'stopped':
    case 'evicted': return paint('✗', 31, useColor);
  }
}

function nodeTag(node: RecordedFiberNode): string {
  if (node.originKind === 'tool_relay') return ' [relay]';
  if (node.role) return ` [${node.role}]`;
  if (node.originKind === 'spawn') return ' [spawn]';
  if (node.originKind === 'resonance') return ' [resonance]';
  return '';
}

export interface RenderInspectorInput {
  state: FluxInspectorState;
  snapshot: EngineSnapshot;
  graph: SessionGraphSnapshot;
  telemetry: SessionTelemetrySnapshot;
  depth?: DepthSetting;
  width: number;
  maxRows?: number;
  useColor?: boolean;
}

export interface RenderInspectorResult {
  text: string;
  selectedNodeId?: string;
  selectedBoardEntryId?: string;
}

export function renderInspectorDrawer(input: RenderInspectorInput): RenderInspectorResult {
  const { state, snapshot, graph, telemetry, depth, useColor = false } = input;
  const width = Math.max(36, input.width);
  const maxRows = Math.max(6, input.maxRows ?? 13);
  const inner = Math.max(28, width - 2);
  const bodyMax = Math.max(3, maxRows - 3);

  const boxRow = (content: string, styled?: string): string => {
    const clipped = clipCells(content, inner - 2);
    const visible = styled ?? clipped;
    const pad = ' '.repeat(Math.max(0, inner - 2 - displayCells(visible)));
    return `│ ${visible}${pad} │`;
  };

  const tabBarPlain = INSPECTOR_TABS
    .map(tab => (tab === state.tab ? `[${TAB_LABELS[tab]}]` : ` ${TAB_LABELS[tab]} `))
    .join(' ');
  const tabBarStyled = INSPECTOR_TABS
    .map(tab => {
      const label = tab === state.tab ? `[${TAB_LABELS[tab]}]` : ` ${TAB_LABELS[tab]} `;
      return tab === state.tab ? paint(label, 1, useColor) : paint(label, 2, useColor);
    })
    .join(' ');
  const hint = '←/→ 切页 · ↑/↓ 选择 · Esc 收起';
  const tabWithHint = displayCells(tabBarPlain) + 2 + displayCells(hint) <= inner - 2
    ? {
      plain: `${tabBarPlain}  ${hint}`,
      styled: `${tabBarStyled}  ${paint(hint, 2, useColor)}`,
    }
    : { plain: tabBarPlain, styled: tabBarStyled };

  const body: string[] = [];
  let selectedNodeId = state.selectedNodeId;
  let selectedBoardEntryId: string | undefined;

  if (state.tab === 'topo') {
    const rows = buildNodeTreeRows(graph);
    const activeCount = snapshot.activeThoughts.length;
    const queuedCount = snapshot.queuedThoughts.length;
    const inFlightTools = snapshot.inFlightTools.length;
    const summary = `Epoch ${snapshot.epoch} │ 运行 ${activeCount} · 排队 ${queuedCount} · 工具执行中 ${inFlightTools} · 总节点 ${rows.length} │ Enter 详情 · K 终止`;
    body.push(boxRow(summary, paint(clipCells(summary, inner - 2), 36, useColor)));

    if (!rows.length) {
      state.cursor = 0;
      body.push(boxRow('暂无节点记录，发送任务后将在此实时显示执行拓扑。'));
    } else {
      state.cursor = Math.max(0, Math.min(state.cursor, rows.length - 1));
      const listSlots = Math.max(1, bodyMax - 1);
      const start = Math.max(0, Math.min(state.cursor - Math.floor(listSlots / 2), rows.length - listSlots));
      const visible = rows.slice(start, start + listSlots);
      selectedNodeId = rows[state.cursor]!.node.id;
      state.selectedNodeId = selectedNodeId;
      for (const [offset, item] of visible.entries()) {
        const idx = start + offset;
        const selected = idx === state.cursor;
        const { node, prefix } = item;
        const star = node.isMainline ? '★ ' : '';
        const tag = nodeTag(node);
        const prio = node.priority && node.priority !== 'normal' ? ` (${node.priority})` : '';
        const depthTag = ` d${node.relayDepth ?? 0}`;
        const energyTag = !node.unlimitedEnergy && node.energy !== undefined ? ` ⚡${Math.round(node.energy)}` : '';
        const tok = node.totalOutputTokens ? ` · ${formatCompactTokens(node.totalOutputTokens)} out` : '';
        const focus = node.focusPrompt ? ` · ${node.focusPrompt}` : '';
        const rawLine = `${selected ? '›' : ' '} ${prefix}${statusGlyph(node.status, false)} ${star}${node.id}${tag}${prio}${depthTag}${energyTag}${tok}${focus}`;
        const clipped = clipCells(rawLine, inner - 2);
        const styled = selected
          ? paint(clipped, 96, useColor)
          : clipped.replace(statusGlyph(node.status, false), statusGlyph(node.status, useColor));
        body.push(boxRow(clipped, styled));
      }
    }
  } else if (state.tab === 'node') {
    const fallbackId = snapshot.activeThoughts[0]?.id ?? graph.nodeOrder.at(-1);
    const targetId = (state.selectedNodeId && graph.nodes[state.selectedNodeId])
      ? state.selectedNodeId
      : fallbackId;
    const node = targetId ? graph.nodes[targetId] : undefined;
    selectedNodeId = node?.id;
    if (!node) {
      state.cursor = 0;
      body.push(boxRow('暂无可检视的节点。'));
    } else {
      const energyStr = node.unlimitedEnergy ? '⚡∞' : (node.energy !== undefined ? `⚡${Math.round(node.energy)}` : '');
      const prio = node.priority ? ` · ${node.priority}` : '';
      const provider = node.provider ? ` │ Provider: ${node.provider}` : '';
      const limits = node.constraints;
      const constraints = [
        limits?.allowSurface === false && 'no-surface',
        limits?.allowedTools && `tools:[${limits.allowedTools.join(',')}]`,
        limits?.maxTokens !== undefined && `maxTok:${limits.maxTokens}`,
        limits?.maxSliceEntries !== undefined && `maxSlice:${limits.maxSliceEntries}`,
      ].filter(Boolean).join(' ');
      const line1 = `Node ${node.id}${node.isMainline ? ' ★' : ''}${nodeTag(node)} │ ${node.status}${provider} │ Parent: ${node.parentId ?? '-'} │ Depth: ${node.relayDepth ?? 0}${prio} │ E${node.latestEpoch} ${energyStr}`;
      const relayNote = node.relayFromThoughtId
        ? ` │ Relay <- ${node.relayFromThoughtId}${node.completedRelayTools?.length ? ` (${node.completedRelayTools.join(', ')})` : ''}`
        : '';
      const line2 = `${constraints ? constraints + ' │ ' : ''}Focus: ${node.focusPrompt || '(none)'}${relayNote}${node.contextTags.length ? ` │ Tags: [${node.contextTags.join(', ')}]` : ''}`;
      const cachePct = node.totalInputTokens > 0
        ? ` (${(node.totalCachedInputTokens / node.totalInputTokens * 100).toFixed(0)}% cache)`
        : '';
      const boardIds = new Set(node.boardEntryIds);
      const assetIds = new Set(snapshot.blackboard.allEntries
        .filter(entry => boardIds.has(entry.id))
        .flatMap(entry => entry.assets?.map(asset => asset.id) ?? []));
      const assetCount = assetIds.size ? ` · Assets ${assetIds.size}` : '';
      const line3 = `Tokens: In ${formatCompactTokens(node.totalInputTokens)}${cachePct} · Out ${formatCompactTokens(node.totalOutputTokens)} (思考 ${formatCompactTokens(node.totalReasoningTokens)}) │ Board ${node.boardEntryIds.length} · Surface ${node.surfaces.length}${assetCount}`;
      body.push(boxRow(line1, paint(clipCells(line1, inner - 2), 36, useColor)));
      body.push(boxRow(line2));
      body.push(boxRow(line3));

      const events: string[] = [];
      for (const step of node.steps) {
        const calls = step.toolCalls?.length ? ` → [${step.toolCalls.map(c => c.name).join(', ')}]` : '';
        const thought = step.reasoning ? ` 💭 ${step.reasoning}` : '';
        const err = step.error ? ` ✗ ${step.error}` : '';
        events.push(`Infer (${(step.durationMs / 1000).toFixed(1)}s · +${formatCompactTokens(step.outputTokens)} tok)${calls}${thought}${err}`);
      }
      for (const tool of node.tools) {
        const mark = tool.ok === undefined ? '◐' : (tool.ok ? '✓' : '✗');
        const ms = tool.durationMs !== undefined ? ` ${Math.round(tool.durationMs)}ms` : '';
        events.push(`  ${mark} ${tool.toolName}${ms}${tool.outputPreview ? ` — ${tool.outputPreview}` : ''}`);
      }
      if (!events.length) {
        state.cursor = 0;
        body.push(boxRow('  (尚无推理或工具事件记录)'));
      } else {
        const slots = Math.max(1, bodyMax - 3);
        state.cursor = Math.max(0, Math.min(state.cursor, Math.max(0, events.length - slots)));
        for (const rowText of events.slice(state.cursor, state.cursor + slots)) {
          body.push(boxRow(rowText));
        }
      }
    }
  } else if (state.tab === 'board') {
    const supersededSet = new Set(snapshot.blackboard.supersededIds);
    const activeEntries = snapshot.blackboard.activeEntries
      .slice()
      .sort((a, b) => b.salience - a.salience || b.timestamp - a.timestamp);
    const supersededEntries = snapshot.blackboard.allEntries
      .filter(entry => supersededSet.has(entry.id))
      .sort((a, b) => b.timestamp - a.timestamp);
    const ordered = [...activeEntries, ...supersededEntries];
    const header = `Blackboard │ 活跃 ${activeEntries.length} / 总计 ${snapshot.blackboard.totalEntries} (已覆盖 ${supersededSet.size}) │ Del/Ctrl+X 标记覆盖`;
    body.push(boxRow(header, paint(clipCells(header, inner - 2), 36, useColor)));

    if (!ordered.length) {
      state.cursor = 0;
      body.push(boxRow('黑板当前为空。'));
    } else {
      state.cursor = Math.max(0, Math.min(state.cursor, ordered.length - 1));
      const selectedEntry = ordered[state.cursor]!;
      selectedBoardEntryId = selectedEntry.id;
      const listSlots = Math.max(1, bodyMax - 2);
      const start = Math.max(0, Math.min(state.cursor - Math.floor(listSlots / 2), ordered.length - listSlots));
      for (const [offset, entry] of ordered.slice(start, start + listSlots).entries()) {
        const idx = start + offset;
        const selected = idx === state.cursor;
        const isSup = supersededSet.has(entry.id);
        const mark = isSup ? '~' : '●';
        const sal = isSup ? 'superseded' : `sal ${entry.salience.toFixed(2)}`;
        const rawLine = `${selected ? '›' : ' '} ${mark} [${entry.type}]${entry.assets?.length ? ` 📎${entry.assets.length}` : ''} ${entry.id} (E${entry.epoch} · ${sal} · ${entry.createdBy}): ${entry.content}`;
        const clipped = clipCells(rawLine, inner - 2);
        const styled = selected ? paint(clipped, 96, useColor) : isSup ? paint(clipped, 2, useColor) : clipped;
        body.push(boxRow(clipped, styled));
      }
      const tags = selectedEntry.tags.length ? ` [${selectedEntry.tags.join(', ')}]` : '';
      const preview = `详情 ${selectedEntry.id}${tags}: ${selectedEntry.content}`;
      body.push(boxRow(preview, paint(clipCells(preview, inner - 2), 33, useColor)));
    }
  } else {
    const call = telemetry.activeCall ?? telemetry.lastCall;
    const pct = telemetry.contextWindowTokens
      ? Math.round(telemetry.latestContextTokens / telemetry.contextWindowTokens * 100)
      : 0;
    const ledger = snapshot.energyLedger;
    const totalIn = telemetry.cumUncachedInputTokens + telemetry.cumCachedInputTokens;
    const cumCachePct = totalIn > 0 ? (telemetry.cumCachedInputTokens / totalIn * 100).toFixed(1) : '0.0';
    const energySummary = ledger.unlimitedEnergy
      ? `能量账本: 不限 (⚡∞) │ 已注入 ${Math.round(ledger.totalEnergyInjected)} · cThink ${ledger.cThink} │ 共振池 ${Math.round(ledger.resonanceEnergyUsed)}/${Math.round(ledger.resonanceEnergyPool)}`
      : ledger.maxSessionEnergy !== null
        ? `能量账本: 剩余 ${Math.round(ledger.remainingSessionBudget ?? 0)}/${Math.round(ledger.maxSessionEnergy)} (已注入 ${Math.round(ledger.totalEnergyInjected)}) │ cThink ${ledger.cThink} │ 共振池 ${Math.round(ledger.resonanceEnergyUsed)}/${Math.round(ledger.resonanceEnergyPool)}`
        : `能量账本: 单轮预算 ${formatDepthShort(depth)} (累计注入 ${Math.round(ledger.totalEnergyInjected)}) │ cThink ${ledger.cThink} · eMin ${ledger.eMin} │ 共振池 ${Math.round(ledger.resonanceEnergyUsed)}/${Math.round(ledger.resonanceEnergyPool)}`;
    const lines = [
      call
        ? `本轮${telemetry.activeCall ? '进行中' : '最新调用'} (Gen #${call.genNumber}) │ 流式 ${call.streamTokPerSec.toFixed(1)} tok/s · E2E ${call.e2eTokPerSec.toFixed(1)} tok/s`
        : '本轮最新调用 │ 暂无 LLM 调用',
      `响应耗时: TTFT ${((call?.ttftMs ?? 0) / 1000).toFixed(2)}s · Stream ${((call?.streamMs ?? 0) / 1000).toFixed(2)}s · Total ${((call?.totalMs ?? 0) / 1000).toFixed(1)}s`,
      `当前上下文: ${formatExactInt(call?.contextTokens ?? 0)} (新增 ${formatExactInt(call?.uncachedInputTokens ?? 0)} + 缓存 ${formatExactInt(call?.cachedInputTokens ?? 0)}, ${((call?.cacheHitRate ?? 0) * 100).toFixed(1)}%)`,
      `本步输出量: ${formatExactInt(call?.outputTokens ?? 0)} (思考 ${formatExactInt(call?.reasoningTokens ?? 0)} + 正文/工具 ${formatExactInt(call?.contentToolTokens ?? 0)})`,
      `压缩水位线: ${formatCompactTokens(telemetry.latestContextTokens)} / ${formatCompactTokens(telemetry.contextWindowTokens)} (${pct}%) · 余 ${formatCompactTokens(Math.max(0, telemetry.contextWindowTokens - telemetry.latestContextTokens))}`,
      `会话累计 (${telemetry.questionCount} turns / ${telemetry.generationCount} calls): In ${formatCompactTokens(telemetry.cumUncachedInputTokens)}+${formatCompactTokens(telemetry.cumCachedInputTokens)} (${cumCachePct}%) · Out ${formatCompactTokens(telemetry.cumOutputTokens)}`,
      energySummary,
    ];
    for (const line of lines.slice(0, bodyMax)) body.push(boxRow(line));
  }

  const top = `┌${'─'.repeat(inner)}┐`;
  const bottom = `└${'─'.repeat(inner)}┘`;
  return {
    text: [top, boxRow(tabWithHint.plain, tabWithHint.styled), ...body.slice(0, bodyMax), bottom].join('\n'),
    selectedNodeId,
    selectedBoardEntryId,
  };
}
