import { AsyncLocalStorage } from 'node:async_hooks';
import type { ProviderUsageSample } from '../types.js';

type Usage = Partial<ProviderUsageSample>;
interface Store { usage: Usage }
const als = new AsyncLocalStorage<Store>();
let telemetryFetch: typeof fetch | undefined;

function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function record(value: unknown): Record<string, any> | undefined {
  return value && typeof value === 'object' ? value as Record<string, any> : undefined;
}

export function extractUsageFromPayload(json: Record<string, unknown>, acc?: Usage): Usage | null {
  const usage = record(json.usage);
  if (json.type === 'message_start') {
    const u = record(record(json.message)?.usage);
    if (!u) return null;
    const raw = number(u.input_tokens) ?? 0;
    const read = number(u.cache_read_input_tokens) ?? 0;
    const create = number(u.cache_creation_input_tokens) ?? 0;
    return {
      inputTokens: raw + read + create,
      cachedInputTokens: read,
      outputTokens: acc?.outputTokens ?? 0,
      authoritative: true,
    };
  }
  if (json.type === 'message_delta' && usage) {
    const raw = number(usage.input_tokens);
    const read = number(usage.cache_read_input_tokens);
    const create = number(usage.cache_creation_input_tokens);
    const deltaInput = raw !== undefined || read !== undefined || create !== undefined
      ? (raw ?? 0) + (read ?? 0) + (create ?? 0)
      : undefined;
    const prevInput = acc?.inputTokens ?? 0;
    const prevCached = acc?.cachedInputTokens ?? 0;
    return {
      ...(acc ?? {}),
      inputTokens: deltaInput !== undefined && deltaInput > prevInput ? deltaInput : prevInput,
      cachedInputTokens: read !== undefined && read > prevCached ? read : prevCached,
      outputTokens: number(usage.output_tokens) ?? acc?.outputTokens ?? 0,
      authoritative: true,
    };
  }
  if (json.type === 'message' && usage) {
    const read = number(usage.cache_read_input_tokens) ?? 0;
    const create = number(usage.cache_creation_input_tokens) ?? 0;
    return {
      inputTokens: (number(usage.input_tokens) ?? 0) + read + create,
      cachedInputTokens: read,
      outputTokens: number(usage.output_tokens) ?? 0,
      authoritative: true,
    };
  }
  const responseUsage = record(record(json.response)?.usage);
  const openai = responseUsage ?? usage;
  if (openai && (number(openai.prompt_tokens) !== undefined || number(openai.input_tokens) !== undefined)) {
    const inputTokens = number(openai.prompt_tokens) ?? number(openai.input_tokens) ?? 0;
    return {
      inputTokens,
      cachedInputTokens: number(record(openai.prompt_tokens_details)?.cached_tokens)
        ?? number(openai.prompt_cache_hit_tokens)
        ?? number(record(openai.input_tokens_details)?.cached_tokens) ?? 0,
      outputTokens: number(openai.completion_tokens) ?? number(openai.output_tokens) ?? 0,
      reasoningTokens: number(record(openai.completion_tokens_details)?.reasoning_tokens)
        ?? number(record(openai.output_tokens_details)?.reasoning_tokens),
      authoritative: true,
    };
  }
  const gemini = record(json.usageMetadata);
  if (gemini) {
    const input = number(gemini.promptTokenCount) ?? 0;
    const cached = number(gemini.cachedContentTokenCount) ?? 0;
    const thoughts = number(gemini.thoughtsTokenCount) ?? 0;
    const candidates = number(gemini.candidatesTokenCount) ?? 0;
    const total = number(gemini.totalTokenCount);
    const output = total !== undefined && thoughts > 0 && total - input >= candidates
      ? Math.max(candidates, total - input) : candidates + thoughts;
    return { inputTokens: input, cachedInputTokens: cached, outputTokens: output,
      reasoningTokens: thoughts, authoritative: true };
  }
  return null;
}

function mergeUsage(store: Store, payload: Record<string, unknown>): void {
  const next = extractUsageFromPayload(payload, store.usage);
  if (next) store.usage = { ...store.usage, ...next };
}

function install(): void {
  if (telemetryFetch && globalThis.fetch === telemetryFetch) return;
  const baseFetch = globalThis.fetch;
  const wrapper: typeof fetch = async (input, init) => {
    const store = als.getStore();
    if (!store) return baseFetch(input, init);
    let requestInit = init;
    let originalInit = init;
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (init?.method?.toUpperCase() === 'POST' && url.endsWith('/chat/completions') && typeof init.body === 'string') {
      try {
        const parsed = JSON.parse(init.body);
        if (parsed.stream === true && parsed.stream_options === undefined) {
          originalInit = init;
          requestInit = { ...init, body: JSON.stringify({ ...parsed, stream_options: { include_usage: true } }) };
        }
      } catch { /* Keep the provider's request unchanged. */ }
    }
    let response = await baseFetch(input, requestInit);
    if (requestInit !== originalInit && response.status === 400) response = await baseFetch(input, originalInit);
    const type = response.headers.get('content-type') ?? '';
    if (type.includes('text/event-stream') && response.body) {
      const decoder = new TextDecoder();
      let pending = '';
      const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          controller.enqueue(chunk);
          pending += decoder.decode(chunk, { stream: true });
          const lines = pending.split(/\r?\n/);
          pending = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            try { mergeUsage(store, JSON.parse(data)); } catch { /* Ignore malformed provider events. */ }
          }
        },
        flush() {
          pending += decoder.decode();
          if (pending.startsWith('data:')) {
            try { mergeUsage(store, JSON.parse(pending.slice(5).trim())); } catch { /* Ignore malformed provider events. */ }
          }
        },
      }));
      return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    if (type.includes('application/json')) {
      try { mergeUsage(store, await response.clone().json() as Record<string, unknown>); } catch { /* Usage is optional. */ }
    }
    return response;
  };
  globalThis.fetch = wrapper;
  telemetryFetch = wrapper;
}

export async function runWithFetchTelemetry<T>(fn: () => Promise<T>): Promise<{ result: T; usage?: ProviderUsageSample }> {
  install();
  const store: Store = { usage: {} };
  const result = await als.run(store, fn);
  const usage = store.usage;
  if (usage.authoritative && typeof usage.inputTokens === 'number' && typeof usage.outputTokens === 'number') {
    return { result, usage: usage as ProviderUsageSample };
  }
  return { result };
}
