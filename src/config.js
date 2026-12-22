import { readFileSync } from 'node:fs';
import { loadConfigFile, saveConfigFile, CONFIG_PATH } from './theme.js';

// ---------------------------------------------------------------------------
// Provider registry. Every provider speaks either the OpenAI chat-completions
// wire format or Anthropic messages format; both stream SSE.
// ---------------------------------------------------------------------------

export const PROVIDERS = {
  ollama: {
    name: 'Ollama (local)',
    kind: 'openai',
    baseURL: process.env.OLLAMA_HOST || 'http://localhost:11434/v1',
    apiKeyEnv: [],
    models: [], // discovered live via /v1/models
    defaultModel: null,
  },
  openai: {
    name: 'OpenAI',
    kind: 'openai',
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: ['OPENAI_API_KEY'],
    models: [
      { id: 'gpt-4o', label: 'GPT-4o' },
      { id: 'gpt-4o-mini', label: 'GPT-4o mini' },
      { id: 'o3-mini', label: 'o3-mini' },
    ],
    defaultModel: 'gpt-4o-mini',
  },
  anthropic: {
    name: 'Anthropic',
    kind: 'anthropic',
    baseURL: 'https://api.anthropic.com/v1',
    apiKeyEnv: ['ANTHROPIC_API_KEY'],
    models: [
      { id: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
      { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' },
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
    ],
    defaultModel: 'claude-sonnet-4-5',
  },
  mistral: {
    name: 'Mistral AI',
    kind: 'openai',
    baseURL: 'https://api.mistral.ai/v1',
    apiKeyEnv: ['MISTRAL_API_KEY'],
    models: [
      { id: 'mistral-large-latest', label: 'Mistral Large' },
      { id: 'mistral-small-latest', label: 'Mistral Small' },
      { id: 'codestral-latest', label: 'Codestral' },
    ],
    defaultModel: 'mistral-large-latest',
  },
  custom: {
    name: 'Custom (OpenAI-compatible)',
    kind: 'openai',
    baseURL: process.env.LACLI_API_BASE || 'http://localhost:8080/v1',
    apiKeyEnv: ['LACLI_API_KEY'],
    apiKeyFile: ['~/.lacli_key'],
    models: process.env.LACLI_MODEL ? [{ id: process.env.LACLI_MODEL, label: process.env.LACLI_MODEL }] : [],
    defaultModel: process.env.LACLI_MODEL || null,
  },
};

const DEFAULT_PROVIDER = 'ollama';

/**
 * Built-in registry merged with any providers the user defines in their
 * config file under "providers". This keeps private endpoints (corporate
 * gateways, research clusters, …) out of the shipped code: users put them
 * in ~/.config/lacli/config.json instead.
 */
export function allProviders(file = {}) {
  const merged = { ...PROVIDERS };
  const extra = file.providers;
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    for (const [id, def] of Object.entries(extra)) {
      if (def && typeof def === 'object' && def.kind) merged[id] = def;
    }
  }
  return merged;
}

function resolveApiKey(provider) {
  for (const env of provider.apiKeyEnv || []) {
    if (process.env[env]) return process.env[env];
  }
  for (const f of provider.apiKeyFile || []) {
    const p = f.startsWith('~') ? f.replace('~', process.env.HOME || '') : f;
    try {
      const key = readFileSync(p, 'utf8').trim();
      if (key) return key;
    } catch { /* ignore */ }
  }
  return null;
}

export class Config {
  constructor() {
    this.file = loadConfigFile();
    this.providers = allProviders(this.file);
    this.provider = this.file.provider || DEFAULT_PROVIDER;
    if (!this.providers[this.provider]) this.provider = DEFAULT_PROVIDER;
    this.model = this.file.model || null;
    this.zen = Boolean(this.file.zen);
    this.autoApprove = Boolean(this.file.autoApprove);
  }

  get providerDef() {
    return this.providers[this.provider];
  }

  get apiKey() {
    return resolveApiKey(this.providerDef);
  }

  get modelId() {
    return this.model || this.providerDef.defaultModel || (this.providerDef.models[0]?.id ?? null);
  }

  setProvider(id, model) {
    if (!this.providers[id]) throw new Error(`unknown provider: ${id}`);
    this.provider = id;
    this.model = model || this.providers[id].defaultModel || null;
    this.file.provider = id;
    this.file.model = this.model;
    saveConfigFile(this.file);
  }

  setModel(id) {
    this.model = id;
    this.file.model = id;
    saveConfigFile(this.file);
  }

  setZen(on) {
    this.zen = on;
    this.file.zen = on;
    saveConfigFile(this.file);
  }

  setAutoApprove(on) {
    this.autoApprove = on;
    this.file.autoApprove = on;
    saveConfigFile(this.file);
  }

  /** List models of one provider: static registry + live discovery for
   *  openai-compatible providers without a static list (e.g. local ollama). */
  async listModels(providerId = this.provider) {
    const def = this.providers[providerId];
    if (!def) return [];
    if (def.kind === 'openai' && (!def.models || def.models.length === 0)) {
      const key = resolveApiKey(def);
      try {
        const res = await fetch(`${def.baseURL}/models`, {
          headers: key ? { Authorization: `Bearer ${key}` } : {},
          signal: AbortSignal.timeout(3000),
        });
        if (res.ok) {
          const data = await res.json();
          const ids = (data.data || data.models || []).map((m) => m.id || m.name);
          if (ids.length) return ids.map((id) => ({ id, label: id }));
        }
      } catch { /* offline: fall through */ }
      return [];
    }
    return def.models || [];
  }

  /**
   * Combined catalog across every provider (built-in + user-defined),
   * each entry tagged with its provider. Unreachable/offline providers
   * simply contribute nothing. Adding a manual provider never hides the
   * auto-detected local ones.
   */
  async listAllModels() {
    const groups = await Promise.all(
      Object.keys(this.providers).map(async (pid) => {
        const models = await this.listModels(pid);
        return models.map((m) => ({ ...m, provider: pid }));
      }),
    );
    return groups.flat();
  }
}

export { CONFIG_PATH };