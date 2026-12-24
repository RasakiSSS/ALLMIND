import { createHash } from 'node:crypto';
import type { LLMProtocol } from 'flux-mind';
import { PROTOCOL_DEFAULTS } from './store.js';

export interface FetchedModelInfo {
  id: string;
  displayName?: string;
  contextWindowTokens?: number;
  ownedBy?: string;
}

export interface ModelFetchConfig {
  protocol: LLMProtocol;
  baseUrl?: string;
  apiKey?: string;
}

interface FetchOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

function normalizeOpenAIBase(baseUrl?: string): string {
  return (baseUrl || PROTOCOL_DEFAULTS['openai-responses'].baseUrl!)
    .replace(/\/(?:chat\/completions|responses)\/?$/i, '')
    .replace(/\/+$/, '');
}

function normalizeAnthropicBase(baseUrl?: string): string {
  return (baseUrl || PROTOCOL_DEFAULTS.anthropic.baseUrl!)
    .replace(/\/messages\/?$/i, '')
    .replace(/\/+$/, '');
}

function normalizeGeminiBase(baseUrl?: string): string {
  return (baseUrl || PROTOCOL_DEFAULTS.gemini.baseUrl!)
    .replace(/\/models(?:\/[^/?#]+)?\/?$/i, '')
    .replace(/\/+$/, '');
}

function payloadModels(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) return payload.filter(item => item && typeof item === 'object') as Record<string, unknown>[];
  if (!payload || typeof payload !== 'object') return [];
  const record = payload as Record<string, unknown>;
  const items = Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : [];
  return items.filter(item => item && typeof item === 'object') as Record<string, unknown>[];
}

function contextTokens(item: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = item[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

function deduplicate(models: FetchedModelInfo[]): FetchedModelInfo[] {
  const seen = new Set<string>();
  return models.filter(model => {
    if (!model.id || seen.has(model.id)) return false;
    seen.add(model.id);
    return true;
  });
}

async function requestJson(url: string, headers: Record<string, string>, options: FetchOptions): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('Model request timed out')), options.timeoutMs ?? 5_000);
  const onAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await fetch(url, { method: 'GET', headers, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

async function checkedJson(response: Response): Promise<unknown> {
  if (!response.ok) throw new Error(`Model list request returned HTTP ${response.status}`);
  return response.json();
}

export async function fetchProviderModels(
  config: ModelFetchConfig,
  options: FetchOptions = {},
): Promise<FetchedModelInfo[]> {
  const apiKey = config.apiKey ?? '';
  if (config.protocol === 'openai-chat' || config.protocol === 'openai-responses') {
    const base = normalizeOpenAIBase(config.baseUrl);
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    let response = await requestJson(`${base}/models`, headers, options);
    if (response.status === 404 && !/\/v1$/i.test(base)) {
      response = await requestJson(`${base}/v1/models`, headers, options);
    }
    const payload = await checkedJson(response);
    const ignored = /^(text-embedding|tts-|whisper-|dall-e-|omni-moderation|text-moderation|babbage-002|davinci-002)/i;
    const models = payloadModels(payload).flatMap(item => {
      const id = typeof item.id === 'string' ? item.id : '';
      if (!id || ignored.test(id)) return [];
      return [{ id, ...(typeof item.owned_by === 'string' ? { ownedBy: item.owned_by } : {}),
        ...(contextTokens(item, 'context_length', 'max_context_length', 'context_window') !== undefined
          ? { contextWindowTokens: contextTokens(item, 'context_length', 'max_context_length', 'context_window') }
          : {}) }];
    });
    return deduplicate(models);
  }

  if (config.protocol === 'anthropic') {
    const base = normalizeAnthropicBase(config.baseUrl);
    const endpoint = /\/v1$/i.test(base) ? `${base}/models` : `${base}/v1/models`;
    const headers: Record<string, string> = { 'anthropic-version': '2023-06-01' };
    if (apiKey) headers['x-api-key'] = apiKey;
    let response = await requestJson(endpoint, headers, options);
    if (response.status === 401 && apiKey) {
      response = await requestJson(endpoint, { 'anthropic-version': '2023-06-01', Authorization: `Bearer ${apiKey}` }, options);
    }
    const payload = await checkedJson(response);
    return deduplicate(payloadModels(payload).flatMap(item => {
      const id = typeof item.id === 'string' ? item.id : '';
      return id ? [{ id, ...(typeof item.display_name === 'string' ? { displayName: item.display_name } : {}) }] : [];
    }));
  }

  const base = normalizeGeminiBase(config.baseUrl);
  const headers: Record<string, string> = {};
  if (apiKey) headers['x-goog-api-key'] = apiKey;
  const payload = await checkedJson(await requestJson(`${base}/models?pageSize=100`, headers, options));
  const models = payloadModels(payload).flatMap(item => {
    if (Array.isArray(item.supportedGenerationMethods)
      && !item.supportedGenerationMethods.includes('generateContent')) return [];
    const name = typeof item.name === 'string' ? item.name.replace(/^models\//, '') : '';
    return name ? [{ id: name,
      ...(typeof item.displayName === 'string' ? { displayName: item.displayName } : {}),
      ...(contextTokens(item, 'inputTokenLimit') !== undefined
        ? { contextWindowTokens: contextTokens(item, 'inputTokenLimit') }
        : {}) }] : [];
  });
  return deduplicate(models);
}

interface CachedModels { expiresAt: number; models: FetchedModelInfo[] }

export class ModelCatalogCache {
  private readonly cache = new Map<string, CachedModels>();
  constructor(private readonly ttlMs = 5 * 60_000) {}

  async getModels(
    config: ModelFetchConfig,
    options: FetchOptions & { forceRefresh?: boolean } = {},
  ): Promise<FetchedModelInfo[]> {
    const apiKeyHash = createHash('sha256').update(config.apiKey ?? '').digest('hex');
    const key = `${config.protocol}|${config.baseUrl ?? ''}|${apiKeyHash}`;
    const cached = this.cache.get(key);
    if (!options.forceRefresh && cached && cached.expiresAt > Date.now()) return structuredClone(cached.models);
    const models = await fetchProviderModels(config, options);
    this.cache.set(key, { expiresAt: Date.now() + this.ttlMs, models: structuredClone(models) });
    return models;
  }
}
