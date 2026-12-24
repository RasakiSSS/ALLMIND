import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveLLMConfigFromEnv } from 'flux-mind';
import { normalizePermissionMode } from '../types.js';
import type { AllmindConfig, ProviderProfile, ResolvedProviderConfig } from '../types.js';

export function resolveHomeDir(homeDir?: string): string {
  return homeDir ?? process.env.ALLMIND_HOME ?? path.join(os.homedir(), '.allmind');
}

const defaults: AllmindConfig = {
  version: 1,
  defaultProvider: 'openai',
  defaultMode: 'auto-edit',
  providers: {
    'openai': {
      name: 'openai',
      protocol: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1',
      apiKeyEnv: 'OPENAI_API_KEY',
      defaultModel: 'gpt-5-codex',
      models: ['gpt-5-codex', 'gpt-5', 'gpt-4.1', 'o4-mini'],
      reasoningEffort: 'medium',
      stream: true,
    },
    'openai-chat': {
      name: 'openai-chat',
      protocol: 'openai-chat',
      baseUrl: 'https://api.openai.com/v1',
      apiKeyEnv: 'OPENAI_API_KEY',
      defaultModel: 'gpt-4o-mini',
      models: ['gpt-4o-mini', 'gpt-4o'],
      stream: true,
    },
    'anthropic': {
      name: 'anthropic',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      defaultModel: 'claude-sonnet-4-5',
      models: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-3-7-sonnet-latest'],
      reasoningEffort: 'medium',
      stream: true,
    },
    'gemini': {
      name: 'gemini',
      protocol: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKeyEnv: 'GEMINI_API_KEY',
      defaultModel: 'gemini-2.5-pro',
      models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
      reasoningEffort: 'medium',
      stream: true,
    },
    'deepseek': {
      name: 'deepseek',
      protocol: 'openai-chat',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      defaultModel: 'deepseek-chat',
      models: ['deepseek-chat', 'deepseek-reasoner'],
      stream: true,
    },
  },
};

type Overrides = Partial<Omit<ResolvedProviderConfig, 'hasApiKey' | 'apiKeyEnv'>>;

export class ConfigStore {
  private readonly homeDir: string;

  constructor(options: { homeDir?: string } = {}) {
    this.homeDir = resolveHomeDir(options.homeDir);
  }

  getHomeDir(): string {
    return this.homeDir;
  }

  getConfigPath(): string {
    return path.join(this.homeDir, 'config.json');
  }

  load(): AllmindConfig {
    const config = structuredClone(defaults);
    const file = this.getConfigPath();
    if (!fs.existsSync(file)) return config;
    const saved: Partial<AllmindConfig> = JSON.parse(fs.readFileSync(file, 'utf8'));
    const providers = { ...config.providers };
    for (const [name, profile] of Object.entries(saved.providers ?? {})) {
      if (name === '__proto__') throw new Error('Invalid provider name');
      providers[name] = { ...providers[name], ...profile, name };
    }
    return { ...config, ...saved, providers, defaultMode: normalizePermissionMode(saved.defaultMode) };
  }

  save(config: AllmindConfig): void {
    fs.mkdirSync(this.homeDir, { recursive: true, mode: 0o700 });
    const file = this.getConfigPath();
    if (process.platform !== 'win32' && fs.existsSync(file)) fs.chmodSync(file, 0o600);
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  }

  resolveActiveProvider(overrides: Overrides = {}): ResolvedProviderConfig {
    const config = this.load();
    const env = process.env;
    const generic = !overrides.providerName;
    const requested = overrides.protocol ?? (generic && env.LLM_PROTOCOL
      ? resolveLLMConfigFromEnv().protocol
      : undefined);
    const preferred = config.providers[config.defaultProvider];
    const providerName = overrides.providerName ?? (requested && requested !== preferred?.protocol
      ? (requested === 'openai-responses' ? 'openai' : requested)
      : config.defaultProvider);
    const profile = config.providers[providerName];
    if (!Object.hasOwn(config.providers, providerName) || !profile) {
      throw new Error(`Unknown provider: ${providerName}`);
    }
    const protocol = requested ?? profile.protocol;
    const fallback = resolveLLMConfigFromEnv(protocol);
    const native = protocol === 'openai-responses' ? defaults.providers.openai! : defaults.providers[protocol]!;
    const keyEnv = profile.apiKeyEnv ?? (!profile.baseUrl || profile.baseUrl === native.baseUrl
      ? native.apiKeyEnv
      : undefined);
    const providerKey = keyEnv ? env[keyEnv] : undefined;
    // Explicit profiles must never inherit a generic key intended for another endpoint.
    const fallbackKey = keyEnv === 'GEMINI_API_KEY' ? env.GOOGLE_API_KEY : undefined;
    const apiKey = overrides.apiKey ?? (generic ? env.LLM_API_KEY : undefined)
      ?? providerKey ?? profile.apiKey ?? fallbackKey ?? '';
    const urlEnv = keyEnv?.replace(/_API_KEY$/, '_BASE_URL');
    const providerUrl = urlEnv && urlEnv !== keyEnv ? env[urlEnv] : undefined;
    return {
      providerName,
      protocol,
      apiKey,
      apiKeyEnv: keyEnv,
      hasApiKey: Boolean(apiKey),
      baseUrl: overrides.baseUrl ?? (generic ? env.LLM_BASE_URL : undefined)
        ?? providerUrl ?? profile.baseUrl ?? (generic ? fallback.baseUrl : native.baseUrl),
      model: overrides.model ?? (generic ? env.LLM_MODEL : undefined) ?? profile.defaultModel ?? fallback.model,
      probeModel: overrides.probeModel ?? config.probeModel,
      reasoningEffort: overrides.reasoningEffort ?? fallback.reasoningEffort ?? profile.reasoningEffort,
      stream: overrides.stream ?? (env.LLM_STREAM ? !/^(false|0|off|no)$/i.test(env.LLM_STREAM) : profile.stream)
        ?? fallback.stream,
      timeoutMs: overrides.timeoutMs ?? profile.timeoutMs,
      maxTokens: overrides.maxTokens ?? profile.maxTokens,
    };
  }

  upsertProvider(profile: ProviderProfile): AllmindConfig {
    if (!profile.name.trim() || profile.name === '__proto__') throw new Error('Invalid provider name');
    const config = this.load();
    config.providers[profile.name] = { ...config.providers[profile.name], ...profile };
    this.save(config);
    return config;
  }

  setDefaultProvider(name: string, model?: string): AllmindConfig {
    const config = this.load();
    const profile = config.providers[name];
    if (!Object.hasOwn(config.providers, name) || !profile) throw new Error(`Unknown provider: ${name}`);
    config.defaultProvider = name;
    if (model) profile.defaultModel = model;
    this.save(config);
    return config;
  }
}
