import { readFileSync } from 'node:fs';
import { loadConfigFile, saveConfigFile, CONFIG_PATH } from './theme.js';

// ---------------------------------------------------------------------------
// Provider registry. Every provider speaks either the OpenAI chat-completions
// wire format or Anthropic messages format; both stream SSE.
// ---------------------------------------------------------------------------

export const PROVIDERS = {
  blablador: {
    name: 'Blablador (Helmholtz AI)',
    kind: 'openai',
    baseURL: 'https://api.blablador.fz-juelich.de/v1',
    apiKeyEnv: ['BLABLADOR_API_KEY'],
    apiKeyFile: ['~/.blablador_key'],
    models: [
      { id: 'alias-large', label: 'Blablador large (balanced)' },
      { id: 'alias-fast', label: 'Blablador fast' },
      { id: 'alias-code', label: 'Blablador code' },
      { id: 'alias-huge', label: 'Blablador huge (slowest)' },
      { id: 'alias-eve', label: 'Blablador EVE (Earth Observation)' },
    ],
    defaultModel: 'alias-large',
  },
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
};

const DEFAULT_PROVIDER = 'blablador';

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
    this.provider = this.file.provider || DEFAULT_PROVIDER;
    if (!PROVIDERS[this.provider]) this.provider = DEFAULT_PROVIDER;
    this.model = this.file.model || null;
    this.zen = Boolean(this.file.zen);
    this.autoApprove = Boolean(this.file.autoApprove);
  }

  get providerDef() {
    return PROVIDERS[this.provider];
  }

  get apiKey() {
    return resolveApiKey(this.providerDef);
  }

  get modelId() {
    return this.model || this.providerDef.defaultModel || (this.providerDef.models[0]?.id ?? null);
  }

  setProvider(id, model) {
    if (!PROVIDERS[id]) throw new Error(`unknown provider: ${id}`);
    this.provider = id;
    this.model = model || PROVIDERS[id].defaultModel || null;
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

  /** List models: static registry + live discovery for openai-compatible. */
  async listModels() {
    const def = this.providerDef;
    if (def.kind === 'openai' && (!def.models || def.models.length === 0)) {
      try {
        const res = await fetch(`${def.baseURL}/models`, {
          headers: this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {},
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
}

export { CONFIG_PATH };