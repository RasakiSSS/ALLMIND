import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveLLMConfigFromEnv } from 'flux-mind';
import { defaultContextWindowForModel, normalizePermissionMode, parseDepthSetting, parseEffortSetting } from '../types.js';
import type { AllmindConfig, DepthSetting, EffortLevel, PermissionMode, ProviderProfile, ResolvedProviderConfig } from '../types.js';
import { parseConfigToml, serializeConfigToml } from './toml.js';

export function resolveHomeDir(homeDir?: string): string {
  return homeDir ?? process.env.ALLMIND_HOME ?? path.join(os.homedir(), '.allmind');
}

export const PROTOCOL_DEFAULTS: Record<ProviderProfile['protocol'], Pick<ProviderProfile, 'baseUrl' | 'apiKeyEnv' | 'defaultModel'>> = {
  'openai-responses': { baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY', defaultModel: 'gpt-5-codex' },
  'openai-chat': { baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY', defaultModel: 'gpt-4o-mini' },
  anthropic: { baseUrl: 'https://api.anthropic.com', apiKeyEnv: 'ANTHROPIC_API_KEY', defaultModel: 'claude-sonnet-4-5' },
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKeyEnv: 'GEMINI_API_KEY', defaultModel: 'gemini-2.5-pro' },
};

const defaults: AllmindConfig = {
  version: 1,
  defaultProvider: 'openai',
  defaultMode: 'workspace-write',
  defaultDepth: 'unlimited',
  defaultModel: undefined,
  defaultReasoningEffort: undefined,
  providers: {
    'openai': {
      name: 'openai',
      protocol: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1',
      apiKeyEnv: 'OPENAI_API_KEY',
      defaultModel: 'gpt-5-codex',
      contextWindowTokens: 272_000,
      stream: true,
    },
    'deepseek': {
      name: 'deepseek',
      protocol: 'openai-chat',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      defaultModel: 'deepseek-chat',
      contextWindowTokens: 128_000,
      stream: true,
    },
  },
};

type Overrides = Partial<Omit<ResolvedProviderConfig, 'hasApiKey' | 'apiKeyEnv' | 'reasoningEffort'>> & {
  reasoningEffort?: ResolvedProviderConfig['reasoningEffort'] | 'off';
};

export class ConfigStore {
  private readonly homeDir: string;

  constructor(options: { homeDir?: string } = {}) {
    this.homeDir = resolveHomeDir(options.homeDir);
  }

  getHomeDir(): string {
    return this.homeDir;
  }

  getConfigPath(): string {
    return path.join(this.homeDir, 'config.toml');
  }

  load(): AllmindConfig {
    const tomlPath = this.getConfigPath();
    const legacyPath = path.join(this.homeDir, 'config.json');
    const saved = fs.existsSync(tomlPath)
      ? parseConfigToml(fs.readFileSync(tomlPath, 'utf8'))
      : fs.existsSync(legacyPath)
        ? JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as Partial<AllmindConfig>
        : {};
    const providers = { ...structuredClone(defaults.providers) };
    for (const [name, profile] of Object.entries(saved.providers ?? {})) {
      if (name === '__proto__' || name === 'constructor' || name === 'prototype') throw new Error('Invalid provider name');
      providers[name] = { ...(Object.hasOwn(providers, name) ? providers[name] : undefined), ...profile, name };
    }
    return {
      ...defaults,
      ...saved,
      defaultMode: normalizePermissionMode(saved.defaultMode ?? defaults.defaultMode),
      defaultDepth: parseDepthSetting(saved.defaultDepth) ?? defaults.defaultDepth,
      providers,
    };
  }

  ensureConfigFile(): { path: string; created: boolean } {
    const file = this.getConfigPath();
    if (fs.existsSync(file)) return { path: file, created: false };
    this.save(this.load());
    return { path: file, created: true };
  }

  save(config: AllmindConfig): void {
    fs.mkdirSync(this.homeDir, { recursive: true, mode: 0o700 });
    const file = this.getConfigPath();
    if (process.platform !== 'win32' && fs.existsSync(file)) fs.chmodSync(file, 0o600);
    fs.writeFileSync(file, serializeConfigToml(config), { mode: 0o600 });
  }

  resolveActiveProvider(overrides: Overrides = {}): ResolvedProviderConfig {
    const config = this.load();
    const env = process.env;
    const generic = !overrides.providerName;
    const requested = overrides.protocol ?? (generic && env.LLM_PROTOCOL
      ? resolveLLMConfigFromEnv().protocol
      : undefined);
    const preferred = config.providers[config.defaultProvider];
    let providerName = overrides.providerName ?? config.defaultProvider;
    if (!overrides.providerName && requested && requested !== preferred?.protocol) {
      providerName = Object.values(config.providers).find(profile => profile.protocol === requested)?.name ?? requested;
    }
    let profile = config.providers[providerName];
    if (!profile && overrides.providerName) {
      throw new Error(`Unknown provider: ${providerName}`);
    }
    const protocol = requested ?? profile?.protocol ?? 'openai-responses';
    const protocolDefault = PROTOCOL_DEFAULTS[protocol];
    if (!profile) {
      profile = {
        name: providerName,
        protocol,
        ...protocolDefault,
        contextWindowTokens: defaultContextWindowForModel(protocolDefault.defaultModel),
        stream: true,
      };
    }
    const fallback = resolveLLMConfigFromEnv(protocol);
    const native = protocolDefault;
    const defaultModel = providerName === config.defaultProvider && config.defaultModel
      && profile.defaultModel === PROTOCOL_DEFAULTS[profile.protocol].defaultModel
      ? config.defaultModel
      : profile.defaultModel;
    const keyEnv = profile.apiKeyEnv ?? (!profile.baseUrl || profile.baseUrl === native.baseUrl
      ? native.apiKeyEnv
      : undefined);
    const providerKey = keyEnv ? env[keyEnv] : undefined;
    // If a user accidentally pasted a raw API key (e.g. sk-...) into api_key_env, use it directly.
    const misplacedKey = !profile.apiKey && keyEnv && providerKey === undefined && !/^[A-Z_][A-Z0-9_]*$/.test(keyEnv)
      ? keyEnv
      : undefined;
    // Explicit profiles must never inherit a generic key intended for another endpoint.
    const fallbackKey = keyEnv === 'GEMINI_API_KEY' ? env.GOOGLE_API_KEY : undefined;
    const apiKey = overrides.apiKey ?? (generic ? env.LLM_API_KEY : undefined)
      ?? providerKey ?? profile.apiKey ?? misplacedKey ?? fallbackKey ?? '';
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
      model: overrides.model ?? (generic ? env.LLM_MODEL : undefined) ?? defaultModel ?? fallback.model ?? native.defaultModel,
      probeModel: overrides.probeModel ?? config.probeModel,
      reasoningEffort: this.resolveReasoningEffort(overrides, env, profile, config),
      stream: overrides.stream ?? (env.LLM_STREAM ? !/^(false|0|off|no)$/i.test(env.LLM_STREAM) : profile.stream)
        ?? fallback.stream,
      timeoutMs: overrides.timeoutMs ?? profile.timeoutMs,
      maxTokens: overrides.maxTokens ?? profile.maxTokens,
      contextWindowTokens: overrides.contextWindowTokens ?? profile.contextWindowTokens
        ?? defaultContextWindowForModel(overrides.model ?? profile.defaultModel),
    };
  }

  private resolveReasoningEffort(
    overrides: Overrides,
    env: NodeJS.ProcessEnv,
    profile: ProviderProfile,
    config: AllmindConfig,
  ): ResolvedProviderConfig['reasoningEffort'] {
    const normalize = (raw?: string): ResolvedProviderConfig['reasoningEffort'] => {
      const parsed = parseEffortSetting(raw);
      return parsed === 'off' ? undefined : parsed;
    };
    if (overrides.reasoningEffort !== undefined) return normalize(overrides.reasoningEffort);
    if (env.LLM_REASONING_EFFORT !== undefined && env.LLM_REASONING_EFFORT.trim() !== '') {
      return normalize(env.LLM_REASONING_EFFORT);
    }
    if (profile.reasoningEffort !== undefined) return normalize(profile.reasoningEffort);
    return normalize(config.defaultReasoningEffort);
  }

  hasExplicitContextWindow(providerName: string): boolean {
    const tomlPath = this.getConfigPath();
    if (fs.existsSync(tomlPath)) {
      return parseConfigToml(fs.readFileSync(tomlPath, 'utf8')).providers?.[providerName]?.contextWindowTokens !== undefined;
    }
    const legacyPath = path.join(this.homeDir, 'config.json');
    if (!fs.existsSync(legacyPath)) return false;
    const saved = JSON.parse(fs.readFileSync(legacyPath, 'utf8')) as Partial<AllmindConfig>;
    return saved.providers?.[providerName]?.contextWindowTokens !== undefined;
  }

  upsertProvider(profile: ProviderProfile): AllmindConfig {
    if (!profile.name.trim() || ['__proto__', 'constructor', 'prototype'].includes(profile.name)) {
      throw new Error('Invalid provider name');
    }
    const config = this.load();
    config.providers[profile.name] = { ...(Object.hasOwn(config.providers, profile.name) ? config.providers[profile.name] : undefined), ...profile };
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

  persistSelection(patch: {
    providerName?: string;
    model?: string;
    reasoningEffort?: EffortLevel | 'off' | null;
    mode?: PermissionMode;
    depth?: DepthSetting;
  }): AllmindConfig {
    const config = this.load();
    if (patch.providerName) {
      if (['__proto__', 'constructor', 'prototype'].includes(patch.providerName)) {
        throw new Error('Invalid provider name');
      }
      if (!Object.hasOwn(config.providers, patch.providerName)) {
        const protocol = (['openai-responses', 'openai-chat', 'anthropic', 'gemini'].includes(patch.providerName)
          ? patch.providerName
          : 'openai-responses') as ProviderProfile['protocol'];
        const proto = PROTOCOL_DEFAULTS[protocol];
        config.providers[patch.providerName] = {
          name: patch.providerName,
          protocol,
          ...proto,
          contextWindowTokens: defaultContextWindowForModel(proto.defaultModel),
          stream: true,
        };
      }
      config.defaultProvider = patch.providerName;
    }
    const targetName = patch.providerName ?? config.defaultProvider;
    const profile = config.providers[targetName];
    if (profile) {
      if (patch.model) {
        profile.defaultModel = patch.model;
        if (config.defaultModel && targetName === config.defaultProvider) {
          config.defaultModel = undefined;
        }
      }
      if (patch.reasoningEffort !== undefined) {
        if (patch.reasoningEffort === null || patch.reasoningEffort === 'off') {
          profile.reasoningEffort = config.defaultReasoningEffort ? 'off' : undefined;
        } else {
          profile.reasoningEffort = patch.reasoningEffort;
        }
      }
    }
    if (patch.mode) config.defaultMode = patch.mode;
    if (patch.depth !== undefined) config.defaultDepth = patch.depth;
    this.save(config);
    return config;
  }
}
