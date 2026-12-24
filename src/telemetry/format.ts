import type { SessionTelemetrySnapshot } from '../types.js';
export function formatCompactTokens(n: number): string {
  if (n < 1_000) return String(Math.round(n));
  if (n < 1_000_000) return `${Number((n / 1_000).toFixed(n < 100_000 ? 1 : 0))}k`;
  return `${Number((n / 1_000_000).toFixed(2))}M`;
}
export function formatExactInt(n: number): string { return Math.round(n).toLocaleString('en-US'); }
export function formatTelemetryStrip(s: SessionTelemetrySnapshot, useColor = false): string {
  const call = s.activeCall ?? s.lastCall;
  const pct = s.contextWindowTokens ? Math.round(s.latestContextTokens / s.contextWindowTokens * 100) : 0;
  const ctx = `Ctx ${formatCompactTokens(s.latestContextTokens)}/${formatCompactTokens(s.contextWindowTokens)} (${pct}%)`;
  const colored = useColor ? `\x1b[${pct < 60 ? 32 : pct <= 85 ? 33 : 31}m${ctx}\x1b[0m` : ctx;
  if (!call) return `${colored} | \u5c31\u7eea`;
  return `${call.streamTokPerSec.toFixed(1)} tok/s | TTFT ${((call.ttftMs ?? 0) / 1000).toFixed(1)}s | ${colored} | Out ${formatCompactTokens(call.outputTokens)}`;
}
export function formatTelemetryCard(s: SessionTelemetrySnapshot, width = 72, useColor = false): string {
  const call = s.activeCall ?? s.lastCall;
  const inner = Math.max(24, width - 2);
  const cells = (v: string) => [...v].reduce((n, c) => n + (/\p{Script=Han}|[\u3000-\u303f\uff01-\uff60]/u.test(c) ? 2 : 1), 0);
  const row = (v: string) => `\u2502 ${v}${' '.repeat(Math.max(0, inner - cells(v) - 2))} \u2502`;
  const pct = s.contextWindowTokens ? Math.round(s.latestContextTokens / s.contextWindowTokens * 100) : 0;
  const tint = (v: string) => useColor ? `\x1b[${pct < 60 ? 32 : pct <= 85 ? 33 : 31}m${v}\x1b[0m` : v;
  const rows = [
    `\u250c${'\u2500'.repeat(inner)}\u2510`,
    row(call ? `\u672c\u8f6e${s.activeCall ? '\u8fdb\u884c\u4e2d' : '\u6700\u65b0\u8c03\u7528'} (Gen #${call.genNumber}${s.activeCall ? ' | \u6d41\u5f0f\u8f93\u51fa\u4e2d' : ''})` : '\u672c\u8f6e\u6700\u65b0\u8c03\u7528'),
    row(`\u751f\u6210\u901f\u5ea6: ${call?.streamTokPerSec.toFixed(1) ?? '0.0'} tok/s | E2E ${call?.e2eTokPerSec.toFixed(1) ?? '0.0'} tok/s`),
    row(`\u54cd\u5e94\u8017\u65f6: TTFT ${((call?.ttftMs ?? 0) / 1000).toFixed(2)}s | Stream ${((call?.streamMs ?? 0) / 1000).toFixed(2)}s | Total ${((call?.totalMs ?? 0) / 1000).toFixed(1)}s`),
    row(`\u5f53\u524d\u4e0a\u4e0b\u6587: ${formatExactInt(call?.contextTokens ?? 0)} (\u65b0\u589e ${formatExactInt(call?.uncachedInputTokens ?? 0)} + \u7f13\u5b58 ${formatExactInt(call?.cachedInputTokens ?? 0)}, ${((call?.cacheHitRate ?? 0) * 100).toFixed(1)}%)`),
    row(`\u672c\u6b65\u8f93\u51fa\u91cf: ${formatExactInt(call?.outputTokens ?? 0)} (\u601d\u8003 ${formatExactInt(call?.reasoningTokens ?? 0)} + \u6b63\u6587/\u5de5\u5177 ${formatExactInt(call?.contentToolTokens ?? 0)})`),
    row(`\u672c\u8f6e\u5408\u8ba1: (${s.currentTurn?.steps ?? 0}\u6b65) ${formatExactInt(s.currentTurn?.outputTokens ?? 0)} | ${((s.currentTurn?.totalMs ?? 0) / 1000).toFixed(1)}s`),
    row(`\u5f53\u524d\u4f1a\u8bdd\u7d2f\u8ba1 (${s.questionCount} turns / ${s.generationCount} calls)`),
    row(tint(`\u538b\u7f29\u6c34\u4f4d\u7ebf: ${formatCompactTokens(s.latestContextTokens)} / ${formatCompactTokens(s.contextWindowTokens)} (${pct}%) | remain ${formatCompactTokens(Math.max(0, s.contextWindowTokens - s.latestContextTokens))}`)),
    row(`\u7d2f\u8ba1\u8f93\u5165\u91cf: ${formatCompactTokens(s.cumUncachedInputTokens)} + ${formatCompactTokens(s.cumCachedInputTokens)} cached (${s.cumCachedInputTokens + s.cumUncachedInputTokens ? (s.cumCachedInputTokens / (s.cumCachedInputTokens + s.cumUncachedInputTokens) * 100).toFixed(1) : '0.0'}%)`),
    row(`\u7d2f\u8ba1\u8f93\u51fa\u91cf: ${formatCompactTokens(s.cumOutputTokens)} (\u601d\u8003 ${formatCompactTokens(s.cumReasoningTokens)} + \u6b63\u6587/\u5de5\u5177 ${formatCompactTokens(s.cumContentToolTokens)})`),
    `\u2514${'\u2500'.repeat(inner)}\u2518`,
  ];
  return rows.join('\n');
}
