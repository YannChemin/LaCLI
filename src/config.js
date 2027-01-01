// ---------------------------------------------------------------------------
// The user's settings: the config file, the providers and their keys, and what
// a setting is when nothing is said about it.
// ---------------------------------------------------------------------------

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { windowFromModelEntry } from './context.js';
import { readHooks } from './hooks.js';
import { DEFAULT_MODE, expandPermissions, modeNamed } from './policy.js';

// ---------------------------------------------------------------------------
// Config: ~/.config/lacli/config.json (JSON, comments stripped)
// ---------------------------------------------------------------------------

const CONFIG_DIR = process.env.XDG_CONFIG_HOME
  ? join(process.env.XDG_CONFIG_HOME, 'lacli')
  : join(homedir(), '.config', 'lacli');

export const CONFIG_PATH = join(CONFIG_DIR, 'config.json');

// Remembered "always allow" approvals live beside the hand-written config, in a
// file the program owns (goose keeps permission.yaml separate for the same
// reason: a machine-written grant list must never clobber a user's settings).
export const PERMISSIONS_PATH = join(CONFIG_DIR, 'permissions.json');

function loadConfigFile() {
  try {
    if (!existsSync(CONFIG_PATH)) return {};
    const raw = readFileSync(CONFIG_PATH, 'utf8');
    // strip // line comments for friendliness
    const cleaned = raw.replace(/^\s*\/\/.*$/gm, '');
    return JSON.parse(cleaned);
  } catch {
    return {};
  }
}

function saveConfigFile(cfg) {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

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
      { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
      { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
    ],
    defaultModel: 'claude-sonnet-5-6',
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

/** How much a model may think: the words the providers share. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** OpenAI lists everything it serves; these are the ones to talk to. */
const isChatModel = (id) => /^(gpt-|o\d|chatgpt-)/.test(id || '') && !/audio|realtime|image|tts|transcribe|search|instruct|embedding/.test(id);

async function getJson(def, url, key, ms) {
  const auth = !key ? {} : def.kind === 'anthropic' ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : { Authorization: `Bearer ${key}` };
  const res = await fetch(url, { headers: auth, signal: AbortSignal.timeout(ms) });
  return res.ok ? res.json() : {};
}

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

function readJson(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

function resolveApiKey(provider, providerId) {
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
  // Fallback: pick up keys configured in other local tools (no secrets baked in).
  // OpenCode stores provider auth in ~/.local/share/opencode/auth.json
  const opencodeAuth = readJson(join(homedir(), '.local', 'share', 'opencode', 'auth.json'));
  if (opencodeAuth && providerId && opencodeAuth[providerId]) {
    const entry = opencodeAuth[providerId];
    if (typeof entry === 'string' && entry.trim()) return entry.trim();
    if (entry && typeof entry === 'object') {
      if (typeof entry.key === 'string' && entry.key.trim()) return entry.key.trim();
      if (typeof entry.token === 'string' && entry.token.trim()) return entry.token.trim();
      if (typeof entry.apiKey === 'string' && entry.apiKey.trim()) return entry.apiKey.trim();
    }
  }
  // Anthropic: also accept ANTHROPIC_API_KEY file-style common locations
  if (providerId === 'anthropic') {
    for (const p of [
      join(homedir(), '.anthropic', 'api_key'),
      join(homedir(), '.config', 'anthropic', 'api_key'),
    ]) {
      try { const k = readFileSync(p, 'utf8').trim(); if (k) return k; } catch { /* ignore */ }
    }
  }
  return null;
}

export function anthropicKeySource() {
  for (const env of (PROVIDERS.anthropic.apiKeyEnv || [])) {
    if (process.env[env]) return `$${env}`;
  }
  const opencodeAuth = readJson(join(homedir(), '.local', 'share', 'opencode', 'auth.json'));
  const a = opencodeAuth?.anthropic;
  if (a && ((typeof a === 'string' && a.trim()) || a.key || a.token || a.apiKey)) {
    return 'opencode auth (~/.local/share/opencode/auth.json)';
  }
  // Claude Code OAuth exists but is not a plain API key LaCLI can use directly.
  const cc = readJson(join(homedir(), '.claude', '.credentials.json'));
  if (cc?.claudeAiOauth?.accessToken) return 'claude-code-oauth (not an API key)';
  return null;
}

/** Mode from config/env, with the legacy `autoApprove` boolean folded in. */
export function resolveMode(file = {}, envMode = null) {
  const fromEnv = modeNamed(envMode);
  if (fromEnv) return fromEnv.name;
  const fromFile = modeNamed(file.mode);
  if (fromFile) return fromFile.name;
  if (file.autoApprove) return 'auto';
  return DEFAULT_MODE;
}

export class Config {
  constructor() {
    this.file = loadConfigFile();
    this.providers = allProviders(this.file);
    this.provider = this.file.provider || DEFAULT_PROVIDER;
    if (!this.providers[this.provider]) this.provider = DEFAULT_PROVIDER;
    this.model = this.file.model || null;
    this.zen = Boolean(this.file.zen);
    // `autoApprove` (the old boolean) survives as an alias for the `auto` mode,
    // so an existing config keeps behaving the same.
    this.mode = resolveMode(this.file, process.env.LACLI_MODE);
    // Context window handling: compact as late as is safe (src/context.js),
    // unless "compactAt" names a share of the window.
    this.autoCompact = this.file.autoCompact === undefined
      ? true
      : Boolean(this.file.autoCompact);
    this.compactAt = Number(this.file.compactAt) > 0 ? Math.min(Number(this.file.compactAt), 0.95) : null;
    // An explicit "contextWindow" is a claim about the model; the number the
    // server reports (or its error message) outranks it.
    this.contextWindowOverride = Number(this.file.contextWindow) > 0
      ? Number(this.file.contextWindow)
      : Number(process.env.LACLI_CONTEXT_WINDOW) > 0
        ? Number(process.env.LACLI_CONTEXT_WINDOW)
        : null;
    const positive = (v, fallback) => (Number(v) > 0 ? Number(v) : fallback);
    // Model requests per message before LaCLI stops and says so.
    this.maxSteps = Math.ceil(positive(this.file.maxSteps, 50));
    // Silence from the model server before the request is retried. Node gives
    // up on its own at 300 s, so a larger number has no effect.
    this.stallMs = positive(this.file.stallSeconds, 290) * 1000;
    // Turns that finished jobs may start on their own between two messages.
    this.jobWakeLimit = Math.ceil(positive(this.file.jobWakeLimit, 10));
    // Off by default: wake the agent once when a job has printed nothing for
    // `jobCheckinMinutes`, so it can judge whether the job is stuck.
    this.jobCheckins = process.env.LACLI_JOB_CHECKINS
      ? process.env.LACLI_JOB_CHECKINS === '1'
      : this.file.jobCheckins === true;
    this.jobCheckinMinutes = positive(this.file.jobCheckinMinutes, 5);
    // A run (/goal, /todo) works unattended: it never stops for an approval.
    this.unattended = this.file.unattended !== false;
    // Before a run ends, the model reviews the evidence in a separate request.
    this.review = this.file.review !== false;
    // How much the model thinks, and how long one reply may be. Both are left to
    // the provider unless set here.
    this.effort = EFFORTS.includes(this.file.effort) ? this.file.effort : null;
    this.maxOutputTokens = Math.floor(positive(this.file.maxOutputTokens, 0)) || null;
    this.limits = {};
    // Shell command that must succeed before a run counts as done.
    this.check = typeof this.file.check === 'string' ? this.file.check.trim() : '';
    this.maxRounds = Math.ceil(positive(this.file.maxRounds, 50));
    // Look at each file the model has changed (src/check.js): true, false, or
    // commands by extension.
    this.editChecks = this.file.editChecks ?? true;
    // Helpers that search and read in a conversation of their own (src/explore.js),
    // with the model in use or another one of the same provider.
    this.explore = this.file.explore !== false;
    this.exploreModel = typeof this.file.exploreModel === 'string' ? this.file.exploreModel.trim() : '';
    // Commands of the user at set moments (src/hooks.js).
    const { hooks, errors } = readHooks(this.file.hooks);
    this.hooks = hooks;
    this.hookErrors = errors;
    // /undo covers shell commands too (src/snapshot.js).
    this.snapshots = this.file.snapshots !== false;
    // Bell and desktop notification when LaCLI needs the user or is done.
    // Off unless asked for.
    this.notify = this.file.notify === true;
    // AGENTS.md / CLAUDE.md of the project go into the system prompt.
    this.instructions = this.file.instructions !== false;
  }

  /** What the server itself says about the current model. Returns its window in
   *  tokens, or null, and keeps the other limits in `modelInfo`. */
  async discoverWindow() {
    const def = this.providerDef;
    const id = this.modelId;
    const get = (url) => getJson(def, url, this.apiKey, 4000);
    const named = (list) => (list || []).find((m) => (m.id || m.name) === id);
    try {
      if (def.kind === 'anthropic') {
        const m = await get(`${def.baseURL}/models/${encodeURIComponent(id)}`);
        const can = m.capabilities;
        this.limits[`${this.provider}/${id}`] = {
          ...(m.max_tokens > 0 ? { maxOutput: m.max_tokens } : {}),
          ...(can?.thinking ? { adaptive: Boolean(can.thinking.types?.adaptive?.supported) } : {}),
          ...(can?.effort ? { effort: Boolean(can.effort.supported) } : {}),
        };
        return m.max_input_tokens || null;
      }
      if (this.provider === 'ollama') {
        // What the loaded model really runs with, not what it was trained for.
        return windowFromModelEntry(named((await get(`${def.baseURL.replace(/\/v1\/?$/, '')}/api/ps`)).models));
      }
      const list = await get(`${def.baseURL}/models`);
      return windowFromModelEntry(named(list.data || list.models));
    } catch { return null; }
  }

  /** Limits and abilities the server stated for the current model. */
  get modelInfo() { return this.limits[`${this.provider}/${this.modelId}`]; }

  get providerDef() {
    return this.providers[this.provider];
  }

  get apiKey() {
    return resolveApiKey(this.providerDef, this.provider);
  }

  get modelId() {
    return this.model || this.providerDef.defaultModel || (this.providerDef.models[0]?.id ?? null);
  }

  /** Authored config rules (opencode `permissions`: last match wins). */
  get permissionRules() {
    return expandPermissions(this.file.permissions);
  }

  /** Folders opened for writing (`"writes": ["~/src", ...]` in the config).
   *  An authored allow, so it is read with the other rules; paths and `~` are
   *  expanded where they are used (policy.js), so an unparseable config `writes`
   *  never throws here. */
  get writeFolders() {
    const w = this.file.writes;
    if (!w) return [];
    return Array.isArray(w) ? w : [w];
  }

  /** Persist a folder opened for writing, so it survives the session. */
  addWriteFolder(dir) {
    const list = Array.isArray(this.file.writes) ? this.file.writes.slice() : [];
    if (!list.includes(dir)) list.push(dir);
    this.file.writes = list;
    saveConfigFile(this.file);
    return list;
  }

  setMode(name) {
    const mode = modeNamed(name);
    if (!mode) throw new Error(`unknown mode: ${name}`);
    this.mode = mode.name;
    this.file.mode = mode.name;
    delete this.file.autoApprove; // one source of truth from now on
    saveConfigFile(this.file);
    return mode;
  }

  setAutoApprove(on) {
    return this.setMode(on ? 'auto' : DEFAULT_MODE).name;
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

  setEffort(level) {
    this.effort = level;
    if (level) this.file.effort = level; else delete this.file.effort;
    saveConfigFile(this.file);
  }

  setZen(on) {
    this.zen = on;
    this.file.zen = on;
    saveConfigFile(this.file);
  }

  setAutoCompact(on) {
    this.autoCompact = Boolean(on);
    this.file.autoCompact = this.autoCompact;
    saveConfigFile(this.file);
    return this.autoCompact;
  }

  setJobCheckins(on) {
    this.jobCheckins = Boolean(on);
    this.file.jobCheckins = this.jobCheckins;
    saveConfigFile(this.file);
    return this.jobCheckins;
  }

  /** List models of one provider: static registry + live discovery for
   *  openai-compatible providers without a static list (e.g. local ollama). */
  async listModels(providerId = this.provider) {
    const def = this.providers[providerId];
    if (!def) return [];
    const known = def.models || [];
    const key = resolveApiKey(def, providerId);
    // A list written in the config is a choice. The built-in ones are only
    // what to show while the provider cannot be asked.
    const builtIn = PROVIDERS[providerId] === def;
    if (known.length && !(builtIn && key)) return known;
    try {
      const data = await getJson(def, `${def.baseURL}/models${def.kind === 'anthropic' ? '?limit=1000' : ''}`, key, 3000);
      const live = (data.data || data.models || [])
        .filter((m) => m.capabilities?.completion_chat !== false && (providerId !== 'openai' || isChatModel(m.id)))
        .map((m) => ({ id: m.id || m.name, label: m.display_name || m.id || m.name }));
      if (live.length) return live;
    } catch { /* offline: fall through */ }
    return known;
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
