import type {
  EngineSnapshot,
  LLMInferInput,
  LLMInferOutput,
  SpawnPriority,
  SurfaceOutput,
  ThoughtConstraints,
  TraceEvent,
} from 'flux-mind';
import type {
  GenerationMetrics,
  RecordedBoardEvent,
  RecordedFiberNode,
  RecordedNodeStep,
  RecordedNodeToolEvent,
  SessionGraphSnapshot,
} from '../types.js';

const MAX_TRANSCRIPT_BYTES = 256 * 1024;
const MAX_TOOL_PREVIEW_CHARS = 2000;

function trimPreview(value: unknown, limit = MAX_TOOL_PREVIEW_CHARS): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.length > limit ? `${value.slice(0, limit)}...[truncated]` : value;
}

function parsePriority(raw: unknown): SpawnPriority | undefined {
  return raw === 'high' || raw === 'normal' || raw === 'low' ? raw : undefined;
}

function snapshotNonSystemMessages(messages: LLMInferInput['messages']): unknown[] {
  const filtered = messages.filter(message => message.role !== 'system');
  try {
    const serialized = JSON.stringify(filtered);
    if (serialized.length <= MAX_TRANSCRIPT_BYTES) return JSON.parse(serialized) as unknown[];
  } catch {
    return [];
  }
  const kept: unknown[] = [];
  let bytes = 2;
  for (let i = filtered.length - 1; i >= 0; i--) {
    const raw = JSON.stringify(filtered[i]);
    if (bytes + raw.length + 1 > MAX_TRANSCRIPT_BYTES) break;
    kept.unshift(JSON.parse(raw));
    bytes += raw.length + 1;
  }
  return kept;
}

export class SessionGraphRecorder {
  private readonly nodes = new Map<string, RecordedFiberNode>();
  private readonly nodeOrder: string[] = [];
  private readonly boardEvents: RecordedBoardEvent[] = [];

  constructor(initial?: SessionGraphSnapshot) {
    if (!initial) return;
    for (const id of initial.nodeOrder ?? Object.keys(initial.nodes ?? {})) {
      const node = initial.nodes?.[id];
      if (!node) continue;
      this.nodes.set(id, structuredClone(node));
      this.nodeOrder.push(id);
    }
    for (const event of initial.boardEvents ?? []) {
      this.boardEvents.push(structuredClone(event));
    }
  }

  private ensureNode(id: string, patch?: Partial<RecordedFiberNode>): RecordedFiberNode {
    const now = Date.now();
    let node = this.nodes.get(id);
    if (!node) {
      node = {
        id,
        parentId: null,
        isMainline: true,
        baseEpoch: 1,
        latestEpoch: 1,
        status: 'running',
        focusPrompt: '',
        contextTags: [],
        createdAt: now,
        updatedAt: now,
        maxSteps: 1,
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
      this.nodes.set(id, node);
      this.nodeOrder.push(id);
    }
    if (patch) {
      for (const [key, value] of Object.entries(patch)) {
        if (value !== undefined) {
          (node as unknown as Record<string, unknown>)[key] = value;
        }
      }
      node.updatedAt = now;
    }
    return node;
  }

  providerForThought(id: string): string | undefined {
    return this.nodes.get(id)?.provider;
  }

  private inferMainline(parentId: string | null, relayFromThoughtId?: string): boolean {
    if (parentId === null) return true;
    if (relayFromThoughtId) {
      return this.nodes.get(relayFromThoughtId)?.isMainline ?? true;
    }
    return false;
  }

  onInferStart(input: LLMInferInput, _model: string, providerLabel?: string): void {
    const packet = input.packet;
    const existing = this.nodes.get(packet.id);
    const relay = packet.incomingRelay;
    const originKind: RecordedFiberNode['originKind'] = relay
      ? 'tool_relay'
      : packet.parentId?.startsWith('resonance:')
        ? 'resonance'
        : packet.role === 'review'
          ? 'review'
          : packet.parentId === null
            ? 'root'
            : 'spawn';
    const node = this.ensureNode(packet.id, {
      role: packet.role ?? existing?.role,
      provider: providerLabel ?? existing?.provider,
      constraints: packet.constraints ? structuredClone(packet.constraints) : existing?.constraints,
      originKind,
      priority: packet.priority ?? existing?.priority,
      relayDepth: packet.relayDepth ?? existing?.relayDepth ?? 0,
      relayFromThoughtId: relay?.fromThoughtId ?? existing?.relayFromThoughtId,
      onResultFocus: relay?.onResultFocus ?? existing?.onResultFocus,
      completedRelayTools: relay?.completedTools.map(tool => tool.toolName) ?? existing?.completedRelayTools,
      parentId: packet.parentId,
      rootIntentId: packet.rootIntentId ?? existing?.rootIntentId,
      isMainline: this.inferMainline(packet.parentId, relay?.fromThoughtId),
      baseEpoch: existing ? existing.baseEpoch : packet.baseEpoch,
      latestEpoch: packet.observedEpoch,
      status: 'running',
      focusPrompt: packet.focusPrompt || existing?.focusPrompt || '',
      contextTags: packet.contextTags?.length ? [...packet.contextTags] : (existing?.contextTags ?? []),
      initialEnergy: existing?.initialEnergy ?? packet.energy,
      energy: packet.energy,
      unlimitedEnergy: packet.unlimitedEnergy,
      maxSteps: input.maxSteps,
    });
    node.messagesSnapshot = snapshotNonSystemMessages(input.messages);
  }

  onInferFinish(input: LLMInferInput, output: LLMInferOutput, metrics: GenerationMetrics): void {
    const packet = input.packet;
    const node = this.ensureNode(packet.id);
    const stepRecord: RecordedNodeStep = {
      step: input.step,
      maxSteps: input.maxSteps,
      timestamp: Date.now(),
      epoch: packet.observedEpoch,
      energy: packet.energy,
      model: metrics.model,
      messageCount: input.messages.length,
      inputTokens: metrics.contextTokens,
      cachedInputTokens: metrics.cachedInputTokens,
      outputTokens: metrics.outputTokens,
      reasoningTokens: metrics.reasoningTokens,
      durationMs: Math.round(metrics.totalMs),
      ttftMs: metrics.ttftMs !== null ? Math.round(metrics.ttftMs) : null,
      ...(output.reasoning ? { reasoning: output.reasoning } : {}),
      ...(output.content ? { content: output.content } : {}),
      ...(output.toolCalls?.length ? { toolCalls: structuredClone(output.toolCalls) } : {}),
    };
    node.steps.push(stepRecord);
    node.stepsExecuted = Math.max(node.stepsExecuted, input.step);
    node.totalInputTokens += metrics.contextTokens;
    node.totalCachedInputTokens += metrics.cachedInputTokens;
    node.totalOutputTokens += metrics.outputTokens;
    node.totalReasoningTokens += metrics.reasoningTokens;
    node.energy = packet.energy;
    node.latestEpoch = packet.observedEpoch;
    node.updatedAt = Date.now();
  }

  onInferError(input: LLMInferInput, model: string, error: unknown, durationMs: number): void {
    const packet = input.packet;
    const node = this.ensureNode(packet.id, { status: 'error' });
    node.steps.push({
      step: input.step,
      maxSteps: input.maxSteps,
      timestamp: Date.now(),
      epoch: packet.observedEpoch,
      energy: packet.energy,
      model,
      messageCount: input.messages.length,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      durationMs: Math.round(durationMs),
      ttftMs: null,
      error: error instanceof Error ? error.message : String(error),
    });
    node.endSummary = error instanceof Error ? error.message : String(error);
    node.updatedAt = Date.now();
  }

  onTrace(event: TraceEvent): void {
    const data = event.data ?? {};
    const thoughtId = event.thoughtId;
    switch (event.type) {
      case 'THOUGHT_START':
      case 'THOUGHT_SPAWN': {
        const targetId = event.type === 'THOUGHT_SPAWN'
          ? ((typeof data.childId === 'string' ? data.childId : undefined) ?? thoughtId)
          : (thoughtId ?? (typeof data.childId === 'string' ? data.childId : undefined));
        if (!targetId) break;
        const parentId = event.parentId ?? (typeof data.parentId === 'string' ? data.parentId : null);
        const existing = this.nodes.get(targetId);
        const role = typeof data.role === 'string' ? data.role : existing?.role;
        const rawRelay = data.incomingRelay && typeof data.incomingRelay === 'object'
          ? data.incomingRelay as {
            fromThoughtId?: string;
            onResultFocus?: string;
            completedTools?: Array<{ toolName?: string }>;
          }
          : undefined;
        const relayFromThoughtId = typeof rawRelay?.fromThoughtId === 'string'
          ? rawRelay.fromThoughtId
          : existing?.relayFromThoughtId;
        const onResultFocus = typeof rawRelay?.onResultFocus === 'string'
          ? rawRelay.onResultFocus
          : existing?.onResultFocus;
        const completedRelayTools = Array.isArray(rawRelay?.completedTools)
          ? rawRelay.completedTools.map(tool => tool?.toolName).filter((name): name is string => typeof name === 'string')
          : existing?.completedRelayTools;
        const originKind: RecordedFiberNode['originKind'] = rawRelay
          ? 'tool_relay'
          : existing?.originKind
            ?? (parentId?.startsWith('resonance:')
              ? 'resonance'
              : role === 'review'
                ? 'review'
                : parentId === null
                  ? 'root'
                  : 'spawn');
        const contextTags = Array.isArray(data.contextTags)
          ? data.contextTags.filter((tag): tag is string => typeof tag === 'string')
          : existing?.contextTags;
        this.ensureNode(targetId, {
          parentId,
          originKind,
          isMainline: existing ? existing.isMainline : this.inferMainline(parentId, relayFromThoughtId),
          role,
          provider: typeof data.provider === 'string' ? data.provider : existing?.provider,
          constraints: data.constraints && typeof data.constraints === 'object'
            ? structuredClone(data.constraints as ThoughtConstraints)
            : existing?.constraints,
          priority: parsePriority(data.priority) ?? existing?.priority,
          relayDepth: typeof data.relayDepth === 'number' ? data.relayDepth : existing?.relayDepth,
          relayFromThoughtId,
          onResultFocus,
          completedRelayTools,
          rootIntentId: typeof data.rootIntentId === 'string' ? data.rootIntentId : existing?.rootIntentId,
          contextTags,
          focusPrompt: typeof data.focusPrompt === 'string' ? data.focusPrompt : existing?.focusPrompt,
          baseEpoch: existing ? existing.baseEpoch : (typeof data.baseEpoch === 'number' ? data.baseEpoch : event.epoch),
          latestEpoch: event.epoch,
          initialEnergy: existing?.initialEnergy ?? (typeof data.allocatedEnergy === 'number' ? data.allocatedEnergy : event.energy),
          energy: typeof data.allocatedEnergy === 'number' ? data.allocatedEnergy : event.energy,
          unlimitedEnergy: typeof data.unlimitedEnergy === 'boolean' ? data.unlimitedEnergy : existing?.unlimitedEnergy,
          stepsExecuted: event.type === 'THOUGHT_START'
            ? Math.max(existing?.stepsExecuted ?? 0, 1)
            : existing?.stepsExecuted,
          status: event.type === 'THOUGHT_SPAWN' ? (existing?.status ?? 'queued') : 'running',
        });
        break;
      }
      case 'TOOL_DISPATCH': {
        const originId = (typeof data.originThoughtId === 'string' ? data.originThoughtId : undefined) ?? thoughtId;
        if (!originId) break;
        const node = this.ensureNode(originId, { latestEpoch: event.epoch });
        const toolEvent: RecordedNodeToolEvent = {
          timestamp: event.timestamp,
          epoch: event.epoch,
          dispatchId: typeof data.dispatchId === 'string' ? data.dispatchId : undefined,
          toolName: typeof data.toolName === 'string' ? data.toolName : 'tool',
          args: data.args && typeof data.args === 'object' ? structuredClone(data.args as Record<string, unknown>) : undefined,
        };
        node.tools.push(toolEvent);
        break;
      }
      case 'TOOL_DONE':
      case 'TOOL_DEDUP': {
        const originId = (typeof data.originThoughtId === 'string' ? data.originThoughtId : undefined) ?? thoughtId;
        if (!originId) break;
        const node = this.ensureNode(originId, { latestEpoch: event.epoch });
        const dispatchId = typeof data.dispatchId === 'string' ? data.dispatchId : undefined;
        const toolName = typeof data.toolName === 'string' ? data.toolName : 'tool';
        let existing = dispatchId ? node.tools.find(item => item.dispatchId === dispatchId) : undefined;
        if (!existing) {
          for (let i = node.tools.length - 1; i >= 0; i--) {
            if (node.tools[i]!.toolName === toolName && node.tools[i]!.ok === undefined) {
              existing = node.tools[i];
              break;
            }
          }
        }
        const ok = event.type === 'TOOL_DEDUP' ? true : data.ok !== false;
        const durationMs = typeof data.durationMs === 'number' ? data.durationMs : undefined;
        const outputPreview = trimPreview(data.output ?? data.outputPreview ?? event.summary);
        const dedupMode = typeof data.dedupMode === 'string'
          ? data.dedupMode
          : data.kind === 'dedup_cache'
            ? 'cache_hit'
            : data.kind === 'dedup_inflight'
              ? 'in_flight_coalesced'
              : undefined;
        const args = data.args && typeof data.args === 'object'
          ? structuredClone(data.args as Record<string, unknown>)
          : undefined;
        if (existing) {
          existing.ok = ok;
          existing.durationMs = durationMs;
          existing.outputPreview = outputPreview;
          if (args && !existing.args) existing.args = args;
          if (dedupMode) existing.dedupMode = dedupMode;
        } else {
          node.tools.push({
            timestamp: event.timestamp,
            epoch: event.epoch,
            dispatchId,
            toolName,
            ...(args ? { args } : {}),
            ok,
            durationMs,
            outputPreview,
            dedupMode,
          });
        }
        break;
      }
      case 'BOARD_WRITE': {
        const entryId = typeof data.entryId === 'string' ? data.entryId : '';
        this.boardEvents.push({
          timestamp: event.timestamp,
          epoch: event.epoch,
          action: 'write',
          entryId,
          entryType: typeof data.entryType === 'string' ? data.entryType : undefined,
          actor: thoughtId ?? (typeof data.createdBy === 'string' ? data.createdBy : undefined),
          summary: event.summary,
        });
        if (thoughtId && entryId) {
          const node = this.ensureNode(thoughtId);
          if (!node.boardEntryIds.includes(entryId)) node.boardEntryIds.push(entryId);
        }
        break;
      }
      case 'BOARD_SUPERSEDE': {
        this.boardEvents.push({
          timestamp: event.timestamp,
          epoch: event.epoch,
          action: 'supersede',
          entryId: typeof data.entryId === 'string' ? data.entryId : '',
          entryType: typeof data.entryType === 'string' ? data.entryType : undefined,
          actor: typeof data.actor === 'string' ? data.actor : thoughtId,
          reason: typeof data.reason === 'string' ? data.reason : undefined,
          summary: event.summary,
        });
        break;
      }
      case 'THOUGHT_KILL': {
        const ids = [
          thoughtId,
          typeof data.originThoughtId === 'string' ? data.originThoughtId : undefined,
          typeof data.relayThoughtId === 'string' ? data.relayThoughtId : undefined,
        ].filter((id): id is string => Boolean(id));
        for (const id of ids) {
          if (id === thoughtId || this.nodes.has(id)) {
            this.ensureNode(id, {
              status: 'killed',
              endedAt: event.timestamp,
              endSummary: event.summary,
              latestEpoch: event.epoch,
            });
          }
        }
        break;
      }
      case 'THOUGHT_DIE': {
        if (!thoughtId) break;
        const existing = this.nodes.get(thoughtId);
        if (existing?.status === 'killed' || existing?.status === 'error') {
          existing.endedAt ??= event.timestamp;
          break;
        }
        this.ensureNode(thoughtId, {
          status: 'dead',
          endedAt: event.timestamp,
          endSummary: event.summary,
          energy: event.energy,
          latestEpoch: event.epoch,
        });
        break;
      }
      case 'THOUGHT_EVICTED_STALE': {
        if (!thoughtId) break;
        this.ensureNode(thoughtId, {
          status: 'evicted',
          endedAt: event.timestamp,
          endSummary: event.summary,
          latestEpoch: event.epoch,
        });
        break;
      }
      case 'THOUGHT_ERROR': {
        if (!thoughtId) break;
        this.ensureNode(thoughtId, {
          status: 'error',
          endedAt: event.timestamp,
          endSummary: event.summary,
          latestEpoch: event.epoch,
        });
        break;
      }
      case 'ENGINE_STOPPED': {
        for (const node of this.nodes.values()) {
          if (
            node.status === 'running'
            || node.status === 'queued'
            || node.status === 'waiting_tool'
            || node.status === 'tool_relay'
            || node.status === 'waiting_join'
          ) {
            node.status = 'stopped';
            node.endedAt ??= event.timestamp;
          }
        }
        break;
      }
      default:
        break;
    }
  }

  onSurface(output: SurfaceOutput): void {
    const isSynthetic = output.thoughtId.startsWith('engine:');
    const existing = this.nodes.get(output.thoughtId);
    const node = this.ensureNode(output.thoughtId, {
      latestEpoch: output.epoch,
      ...(isSynthetic && !existing ? { status: 'dead', isMainline: false, role: 'guard', focusPrompt: 'Engine guard notice' } : {}),
    });
    node.surfaces.push({
      timestamp: output.timestamp,
      epoch: output.epoch,
      urgency: output.urgency,
      message: output.message,
    });
    node.updatedAt = Date.now();
  }

  syncEngineSnapshot(snapshot: EngineSnapshot): void {
    const inFlightOrigins = new Set(snapshot.inFlightTools.map(tool => tool.originThoughtId));
    for (const node of this.nodes.values()) {
      if (inFlightOrigins.has(node.id) && (node.status === 'dead' || node.status === 'waiting_tool')) {
        node.status = 'tool_relay';
      } else if (!inFlightOrigins.has(node.id) && node.status === 'tool_relay') {
        node.status = 'dead';
      }
    }
    for (const packet of snapshot.queuedThoughts) {
      const relay = packet.incomingRelay;
      this.ensureNode(packet.id, {
        role: packet.role,
        constraints: packet.constraints ? structuredClone(packet.constraints) : undefined,
        originKind: relay ? 'tool_relay' : (packet.parentId === null ? 'root' : 'spawn'),
        priority: packet.priority,
        relayDepth: packet.relayDepth ?? 0,
        relayFromThoughtId: relay?.fromThoughtId,
        onResultFocus: relay?.onResultFocus,
        parentId: packet.parentId,
        isMainline: this.inferMainline(packet.parentId, relay?.fromThoughtId),
        baseEpoch: packet.baseEpoch,
        latestEpoch: packet.observedEpoch,
        status: 'queued',
        focusPrompt: packet.focusPrompt,
        contextTags: [...packet.contextTags],
        energy: packet.energy,
        unlimitedEnergy: packet.unlimitedEnergy,
        maxSteps: 1,
      });
    }
    for (const packet of snapshot.activeThoughts) {
      const relay = packet.incomingRelay;
      this.ensureNode(packet.id, {
        role: packet.role,
        constraints: packet.constraints ? structuredClone(packet.constraints) : undefined,
        originKind: relay ? 'tool_relay' : (packet.parentId === null ? 'root' : 'spawn'),
        priority: packet.priority,
        relayDepth: packet.relayDepth ?? 0,
        relayFromThoughtId: relay?.fromThoughtId,
        onResultFocus: relay?.onResultFocus,
        parentId: packet.parentId,
        isMainline: this.inferMainline(packet.parentId, relay?.fromThoughtId),
        baseEpoch: packet.baseEpoch,
        latestEpoch: packet.observedEpoch,
        status: 'running',
        focusPrompt: packet.focusPrompt,
        contextTags: [...packet.contextTags],
        energy: packet.energy,
        unlimitedEnergy: packet.unlimitedEnergy,
        maxSteps: 1,
        stepsExecuted: Math.max(this.nodes.get(packet.id)?.stepsExecuted ?? 0, 1),
      });
    }
  }

  exportSnapshot(): SessionGraphSnapshot {
    const nodes: Record<string, RecordedFiberNode> = {};
    for (const id of this.nodeOrder) {
      const node = this.nodes.get(id);
      if (node) nodes[id] = structuredClone(node);
    }
    return {
      nodes,
      nodeOrder: [...this.nodeOrder],
      boardEvents: structuredClone(this.boardEvents),
    };
  }
}
