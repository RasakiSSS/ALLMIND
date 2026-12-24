import { performance } from 'node:perf_hooks';
import type { ProviderUsageSample, GenerationMetrics, SessionTelemetrySnapshot, TurnMetricsSummary } from '../types.js';
import { estimateTextTokens } from './estimator.js';

export interface CallHandle {
  onDelta(kind: 'reasoning' | 'text' | 'tool_args', delta: string): void;
  finish(output: { content: string; reasoning?: string; toolCalls?: unknown[] }, usage?: ProviderUsageSample): GenerationMetrics;
  fail(): void;
}
type Options = { contextWindowTokens?: number; initial?: SessionTelemetrySnapshot; onUpdate?: (snapshot: SessionTelemetrySnapshot) => void };

function empty(contextWindowTokens = 200_000): SessionTelemetrySnapshot {
  return { questionCount: 0, generationCount: 0, contextWindowTokens, latestContextTokens: 0,
    cumUncachedInputTokens: 0, cumCachedInputTokens: 0, cumOutputTokens: 0,
    cumReasoningTokens: 0, cumContentToolTokens: 0, activeCall: null, lastCall: null, currentTurn: null };
}

export class TelemetryTracker {
  private snapshot: SessionTelemetrySnapshot;
  private listeners = new Set<(snapshot: SessionTelemetrySnapshot) => void>();
  constructor(options: Options = {}) {
    this.snapshot = options.initial ? structuredClone(options.initial) : empty(options.contextWindowTokens);
    if (options.contextWindowTokens) this.snapshot.contextWindowTokens = options.contextWindowTokens;
    if (options.onUpdate) this.listeners.add(options.onUpdate);
  }
  private emit(): void {
    const value = this.exportSnapshot();
    for (const listener of this.listeners) listener(value);
  }
  startTurn(): void {
    const turnNumber = ++this.snapshot.questionCount;
    this.snapshot.currentTurn = { turnNumber, steps: 0, outputTokens: 0, reasoningTokens: 0, contentToolTokens: 0, totalMs: 0 };
    this.emit();
  }
  beginCall(meta: { thoughtId?: string; step?: number; maxSteps?: number; model: string; estimatedInputTokens: number }): CallHandle {
    const startedAt = performance.now();
    let ttftMs: number | null = null;
    let reason = '', content = '', tool = '';
    let done = false;
    let lastEmit = 0;
    const live = () => {
      const now = performance.now();
      const totalMs = now - startedAt;
      const streamMs = ttftMs === null ? totalMs : Math.max(1, totalMs - ttftMs);
      const reasoningTokens = estimateTextTokens(reason);
      const contentToolTokens = estimateTextTokens(content) + estimateTextTokens(tool);
      const outputTokens = reasoningTokens + contentToolTokens;
      return { genNumber: this.snapshot.generationCount + 1, ...meta, streaming: true, startedAt, ttftMs,
        streamMs, totalMs, streamTokPerSec: outputTokens / (streamMs / 1000 || 1),
        e2eTokPerSec: outputTokens / (totalMs / 1000 || 1), contextTokens: meta.estimatedInputTokens,
        uncachedInputTokens: meta.estimatedInputTokens, cachedInputTokens: 0, cacheHitRate: 0,
        outputTokens, reasoningTokens, contentToolTokens, authoritative: false } satisfies GenerationMetrics;
    };
    return {
      onDelta: (kind, delta) => {
        if (done || !delta) return;
        if (ttftMs === null) ttftMs = performance.now() - startedAt;
        if (kind === 'reasoning') reason += delta;
        else if (kind === 'text') content += delta;
        else tool += delta;
        const now = performance.now();
        this.snapshot.activeCall = live();
        if (now - lastEmit >= 80) { lastEmit = now; this.emit(); }
      },
      finish: (output, usage) => {
        if (done) throw new Error('Call already finished');
        done = true;
        const totalMs = performance.now() - startedAt;
        const streamMs = ttftMs !== null ? Math.max(1, totalMs - ttftMs) : totalMs;
        const estReason = estimateTextTokens(output.reasoning ?? '');
        const estContentTool = estimateTextTokens(output.content) + estimateTextTokens(JSON.stringify(output.toolCalls ?? []));
        const authoritative = Boolean(usage?.authoritative && usage.outputTokens > 0);
        const contextTokens = usage?.authoritative && (usage.inputTokens ?? 0) > 0 ? usage.inputTokens : meta.estimatedInputTokens;
        const cachedInputTokens = usage?.authoritative ? Math.min(contextTokens, usage.cachedInputTokens ?? 0) : 0;
        const outputTokens = authoritative ? usage!.outputTokens : estReason + estContentTool;
        let reasoningTokens = estReason;
        let contentToolTokens = estContentTool;
        if (authoritative) {
          if (typeof usage!.reasoningTokens === 'number') {
            reasoningTokens = Math.min(outputTokens, usage!.reasoningTokens);
            contentToolTokens = Math.max(0, outputTokens - reasoningTokens);
          } else if (estReason > 0) {
            reasoningTokens = Math.round(outputTokens * estReason / Math.max(1, estReason + estContentTool));
            contentToolTokens = outputTokens - reasoningTokens;
          } else { reasoningTokens = 0; contentToolTokens = outputTokens; }
        }
        const metrics: GenerationMetrics = { genNumber: ++this.snapshot.generationCount, ...meta, streaming: false,
          startedAt, ttftMs, streamMs, totalMs, streamTokPerSec: outputTokens / (streamMs / 1000 || 1),
          e2eTokPerSec: outputTokens / (totalMs / 1000 || 1), contextTokens,
          uncachedInputTokens: Math.max(0, contextTokens - cachedInputTokens), cachedInputTokens,
          cacheHitRate: contextTokens > 0 ? cachedInputTokens / contextTokens : 0,
          outputTokens, reasoningTokens, contentToolTokens, authoritative: Boolean(usage?.authoritative) };
        this.snapshot.lastCall = metrics;
        this.snapshot.latestContextTokens = contextTokens;
        this.snapshot.activeCall = null;
        this.snapshot.cumUncachedInputTokens += metrics.uncachedInputTokens;
        this.snapshot.cumCachedInputTokens += cachedInputTokens;
        this.snapshot.cumOutputTokens += outputTokens;
        this.snapshot.cumReasoningTokens += reasoningTokens;
        this.snapshot.cumContentToolTokens += contentToolTokens;
        const turn = this.snapshot.currentTurn;
        if (turn) { turn.steps++; turn.outputTokens += outputTokens; turn.reasoningTokens += reasoningTokens; turn.contentToolTokens += contentToolTokens; turn.totalMs += totalMs; }
        this.emit();
        return metrics;
      },
      fail: () => { done = true; this.snapshot.activeCall = null; this.emit(); },
    };
  }
  setContextWindow(tokens: number): void { this.snapshot.contextWindowTokens = tokens; this.emit(); }
  exportSnapshot(): SessionTelemetrySnapshot { return structuredClone(this.snapshot); }
  importSnapshot(snapshot?: SessionTelemetrySnapshot): void { this.snapshot = snapshot ? structuredClone(snapshot) : empty(this.snapshot.contextWindowTokens); this.emit(); }
  reset(contextWindowTokens = this.snapshot.contextWindowTokens): void { this.snapshot = empty(contextWindowTokens); this.emit(); }
  onUpdate(listener: (snapshot: SessionTelemetrySnapshot) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
}
