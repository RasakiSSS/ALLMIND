import type { AllmindConfig, ProviderProfile } from '../types.js';
import { parseDepthSetting, parseEffortSetting } from '../types.js';

const forbiddenNames = new Set(['__proto__', 'constructor', 'prototype']);
const aliases: Record<string, string> = {
  default_provider: 'defaultProvider',
  default_mode: 'defaultMode',
  default_depth: 'defaultDepth',
  default_model: 'defaultModel',
  default_reasoning_effort: 'defaultReasoningEffort',
  probe_model: 'probeModel',
  base_url: 'baseUrl',
  api_key: 'apiKey',
  api_key_env: 'apiKeyEnv',
  reasoning_effort: 'reasoningEffort',
  context_window_tokens: 'contextWindowTokens',
  timeout_ms: 'timeoutMs',
  max_tokens: 'maxTokens',
};

function removeComments(line: string): string {
  let quote: 'single' | 'double' | undefined;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (quote === 'double') {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quote = undefined;
    } else if (quote === 'single') {
      if (char === "'") quote = undefined;
    } else if (char === '"') quote = 'double';
    else if (char === "'") quote = 'single';
    else if (char === '#') return line.slice(0, i);
  }
  return line;
}

function parseString(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"')) {
    if (!trimmed.endsWith('"')) throw new Error(`Unterminated TOML string: ${value}`);
    return trimmed.slice(1, -1).replace(/\\(["\\nt])/g, (_match, escaped: string) => {
      if (escaped === 'n') return '\n';
      if (escaped === 't') return '\t';
      return escaped;
    });
  }
  if (trimmed.startsWith("'")) {
    if (!trimmed.endsWith("'")) throw new Error(`Unterminated TOML literal string: ${value}`);
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseValue(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {
    if (!trimmed.endsWith(']')) throw new Error('Unterminated TOML array');
    const items: string[] = [];
    let current = '';
    let quote: 'single' | 'double' | undefined;
    let escaped = false;
    for (const char of trimmed.slice(1, -1)) {
      if (quote === 'double') {
        current += char;
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quote = undefined;
      } else if (quote === 'single') {
        current += char;
        if (char === "'") quote = undefined;
      } else if (char === '"') { quote = 'double'; current += char; }
      else if (char === "'") { quote = 'single'; current += char; }
      else if (char === ',') { if (current.trim()) items.push(parseString(current)); current = ''; }
      else current += char;
    }
    if (current.trim()) items.push(parseString(current));
    return items;
  }
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^[+-]?(?:\d(?:_?\d)*)$/.test(trimmed)) return Number(trimmed.replace(/_/g, ''));
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) return parseString(trimmed);
  throw new Error(`Unsupported TOML value: ${value}`);
}

function parseKey(value: string): string {
  const key = value.trim();
  if (key.startsWith('"') || key.startsWith("'")) return parseString(key);
  if (!/^[A-Za-z0-9_-]+$/.test(key)) throw new Error(`Invalid TOML key: ${value}`);
  return key;
}

export function parseConfigToml(content: string): Partial<AllmindConfig> {
  const result: Partial<AllmindConfig> = { providers: {} };
  let providerName: string | undefined;
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    let line = removeComments(lines[index]!).trim();
    if (!line) continue;
    const table = /^\[\s*providers\.(.+)\s*\]$/.exec(line);
    if (table) {
      providerName = parseKey(table[1]!);
      if (forbiddenNames.has(providerName)) throw new Error(`Invalid provider name: ${providerName}`);
      if (!Object.hasOwn(result.providers!, providerName)) {
        result.providers![providerName] = { name: providerName } as ProviderProfile;
      }
      continue;
    }
    const equals = line.indexOf('=');
    if (equals < 1) throw new Error(`Invalid TOML assignment on line ${index + 1}`);
    const rawKey = line.slice(0, equals).trim();
    const key = aliases[rawKey] ?? rawKey;
    let rawValue = line.slice(equals + 1).trim();
    if (rawValue.startsWith('[') && !rawValue.includes(']')) {
      while (++index < lines.length) {
        const next = removeComments(lines[index]!).trim();
        rawValue += ` ${next}`;
        if (next.includes(']')) break;
      }
    }
    const parsed = parseValue(rawValue);
    if (!providerName) {
      if (key === 'version') result.version = Number(parsed) as 1;
      else if (key === 'defaultProvider') result.defaultProvider = String(parsed);
      else if (key === 'defaultMode') result.defaultMode = String(parsed) as AllmindConfig['defaultMode'];
      else if (key === 'defaultDepth') result.defaultDepth = parseDepthSetting(typeof parsed === 'number' ? parsed : String(parsed));
      else if (key === 'defaultModel') result.defaultModel = String(parsed);
      else if (key === 'defaultReasoningEffort') result.defaultReasoningEffort = parseEffortSetting(String(parsed));
      else if (key === 'probeModel') result.probeModel = String(parsed);
      else throw new Error(`Unknown top-level config key: ${rawKey}`);
    } else {
      const profile = result.providers![providerName] as unknown as Record<string, unknown>;
      if (key === 'protocol' && !['openai-responses', 'openai-chat', 'anthropic', 'gemini'].includes(String(parsed))) {
        throw new Error(`Invalid provider protocol: ${String(parsed)}`);
      }
      profile[key] = key === 'reasoningEffort' ? parseEffortSetting(String(parsed)) : parsed;
    }
  }
  return result;
}

function quote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`;
}

function providerTableName(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : quote(name);
}

export function serializeConfigToml(config: AllmindConfig): string {
  const lines = [
    '# ALLMIND global configuration',
    '# Set api_key directly, or set api_key_env to the name of an environment variable.',
    '# Supported protocols are openai-responses, openai-chat, anthropic, and gemini.',
    '# default_mode = "workspace-write" # read-only | ask | workspace-write | full-access',
    '# default_depth = "unlimited" # unlimited | quick (30) | standard (100) | deep (250) | long (400) | <energy>',
    '# default_model = "gpt-5-codex"',
    '# default_reasoning_effort = "off" # off | low | medium | high | xhigh | max',
    '# models = [...] # Leave empty or omit to auto-fetch from the provider API.',
    '',
    `version = ${config.version}`,
    `default_provider = ${quote(config.defaultProvider)}`,
    `default_mode = ${quote(config.defaultMode)}`,
  ];
  if (config.defaultDepth !== undefined && config.defaultDepth !== 'unlimited') {
    lines.push(`default_depth = ${typeof config.defaultDepth === 'number' ? config.defaultDepth : quote(config.defaultDepth)}`);
  }
  if (config.probeModel) lines.push(`probe_model = ${quote(config.probeModel)}`);
  if (config.defaultModel) lines.push(`default_model = ${quote(config.defaultModel)}`);
  if (config.defaultReasoningEffort !== undefined) {
    lines.push(`default_reasoning_effort = ${quote(config.defaultReasoningEffort)}`);
  }
  for (const [name, profile] of Object.entries(config.providers)) {
    if (forbiddenNames.has(name)) throw new Error(`Invalid provider name: ${name}`);
    lines.push('', `[providers.${providerTableName(name)}]`);
    lines.push(`protocol = ${quote(profile.protocol)}`);
    if (profile.baseUrl !== undefined) lines.push(`base_url = ${quote(profile.baseUrl)}`);
    if (profile.apiKey !== undefined) lines.push(`api_key = ${quote(profile.apiKey)}`);
    if (profile.apiKeyEnv !== undefined) lines.push(`api_key_env = ${quote(profile.apiKeyEnv)}`);
    lines.push(`default_model = ${quote(profile.defaultModel)}`);
    if (profile.models) lines.push(`models = [${profile.models.map(quote).join(', ')}]`);
    if (profile.reasoningEffort !== undefined) lines.push(`reasoning_effort = ${quote(profile.reasoningEffort)}`);
    if (profile.contextWindowTokens !== undefined) lines.push(`context_window_tokens = ${profile.contextWindowTokens}`);
    if (profile.timeoutMs !== undefined) lines.push(`timeout_ms = ${profile.timeoutMs}`);
    if (profile.maxTokens !== undefined) lines.push(`max_tokens = ${profile.maxTokens}`);
    if (profile.stream !== undefined) lines.push(`stream = ${profile.stream}`);
  }
  lines.push(
    '',
    '# Example custom providers',
    '# [providers.anthropic-work]',
    '# protocol = "anthropic"',
    '# base_url = "https://api.anthropic.com"',
    '# default_model = "claude-sonnet-4-5"',
    '# api_key_env = "ANTHROPIC_API_KEY"',
    '#',
    '# [providers.gemini-work]',
    '# protocol = "gemini"',
    '# default_model = "gemini-2.5-pro"',
    '# api_key_env = "GEMINI_API_KEY"',
    '#',
    '# [providers.my-proxy]',
    '# protocol = "openai-chat"',
    '# base_url = "https://proxy.example/v1"',
    '# default_model = "my-model"',
    '# api_key_env = "MY_PROXY_API_KEY"',
    '',
  );
  return lines.join('\n');
}
