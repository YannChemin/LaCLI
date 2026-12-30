// ---------------------------------------------------------------------------
// Tiny MCP (Model Context Protocol) stdio client. Zero dependencies.
// Speaks JSON-RPC 2.0 over newline-delimited stdio to a local MCP server.
//
// Used to expose external MCP tool servers (grassgis, debtool, geovision,
// xerj, ...) to LaCLI's agent as callable tools.
// ---------------------------------------------------------------------------

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p.replace(/\$HOME\b/g, homedir());
}

function which(cmd) {
  const paths = (process.env.PATH || '').split(':');
  for (const dir of paths) {
    const full = join(dir, cmd);
    if (existsSync(full)) return full;
  }
  return null;
}

function firstExisting(paths) {
  for (const p of paths) {
    const ep = expandHome(p);
    if (ep && existsSync(ep)) return ep;
  }
  return null;
}

/**
 * Resolve how to launch a configured MCP server.
 * config: { command?: string[] , cwd?: string, env?: object }
 * Returns { command, args, cwd, env } or throws.
 */
export function resolveServerLaunch(name, config = {}) {
  if (Array.isArray(config.command) && config.command.length) {
    const [cmd, ...args] = config.command.map((s) => expandHome(String(s)));
    return { command: cmd, args, cwd: expandHome(config.cwd) || process.cwd(), env: config.env || {} };
  }

  const home = homedir();
  // Built-in defaults for the known local tools.
  const defs = {
    grassgis: () => {
      const dir = firstExisting(['$HOME/dev/MCP_GRASSGIS', '$HOME/dev/grassgis-mcp']);
      const bin = which('grassgis-mcp') || (dir && firstExisting([join(dir, '.venv/bin/grassgis-mcp')]));
      if (bin) return { command: bin, args: [], cwd: dir || process.cwd() };
      if (dir && which('uv')) return { command: 'uv', args: ['run', '--directory', dir, 'grassgis-mcp'], cwd: dir };
      if (dir) return { command: 'python3', args: ['-m', 'grassgis.mcp_server'], cwd: dir, env: { PYTHONPATH: join(dir, 'src') } };
      return null;
    },
    debtool: () => {
      const bin = which('debtool-mcp');
      if (bin) return { command: bin, args: [], cwd: process.cwd() };
      const dir = firstExisting(['$HOME/dev/MCP_Debian', '$HOME/dev/MCP_Debian_tools']);
      if (dir && existsSync(join(dir, '.venv/bin/debtool-mcp'))) return { command: join(dir, '.venv/bin/debtool-mcp'), args: [], cwd: dir };
      if (dir && which('uv')) return { command: 'uv', args: ['run', '--directory', dir, 'debtool-mcp'], cwd: dir };
      if (dir) return { command: 'python3', args: ['-m', 'debtool.mcp_server'], cwd: dir, env: { PYTHONPATH: join(dir, 'src') } };
      return null;
    },
    geovision: () => {
      const dir = firstExisting(['$HOME/dev/MCP_Geovision', '$HOME/dev/MCP_geovision']);
      const bin = which('geovision-mcp') || (dir && firstExisting([join(dir, '.venv/bin/geovision-mcp')]));
      if (bin) return { command: bin, args: [], cwd: dir || process.cwd() };
      if (dir && which('uv')) return { command: 'uv', args: ['run', '--directory', dir, 'geovision-mcp'], cwd: dir };
      if (dir) return { command: 'python3', args: ['-m', 'geovision.mcp_server'], cwd: dir, env: { PYTHONPATH: join(dir, 'src') } };
      return null;
    },
    xerj: () => {
      const bin = which('xerj-mcp') || which('xerj');
      if (bin) {
        // `xerj mcp` speaks MCP stdio and proxies to a running xerj node.
        const args = bin.endsWith('xerj-mcp') ? [] : ['mcp'];
        return { command: bin, args, cwd: process.cwd() };
      }
      return null;
    },
  };

  const resolver = defs[name];
  const resolved = resolver ? resolver() : null;
  if (resolved) return { env: {}, ...resolved };
  throw new Error(`MCP server "${name}" not found (no command configured and no known install)`);
}

export const DEFAULT_MCP_SERVERS = {
  grassgis: { enabled: true, note: 'GRASS GIS knowledge/toolbox (read-only)' },
  debtool: { enabled: true, note: 'Debian package/command discovery (read-only)' },
  geovision: { enabled: true, note: 'Offline Earth imagery understanding (read-only)' },
  xerj: { enabled: true, note: 'XERJ search/MCP (proxies to running local node)' },
};

class JsonRpcStdio {
  constructor(proc) {
    this.proc = proc;
    this.id = 0;
    this.pending = new Map();
    this.buf = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this._onData(chunk));
    proc.on('error', (err) => this._failAll(err));
    proc.on('exit', (code, sig) => this._failAll(new Error(`MCP server exited (${code ?? sig ?? '?'})`)));
  }

  _onData(chunk) {
    this.buf += chunk;
    let idx;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
      // notifications ignored
    }
  }

  _failAll(err) {
    for (const { reject } of this.pending.values()) reject(err);
    this.pending.clear();
  }

  request(method, params = {}, timeoutMs = 30000) {
    const id = ++this.id;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`MCP timeout: ${method}`)); }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try { this.proc.stdin.write(payload); } catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }

  notify(method, params = {}) {
    try { this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); } catch { /* ignore */ }
  }

  close() {
    try { this.proc.kill(); } catch { /* ignore */ }
  }
}

export class McpManager {
  constructor(getConfig) {
    this._getConfig = getConfig; // () => { mcpServers: {...} }
    this._clients = new Map();   // name -> { rpc, launch, tools }
  }

  serverConfigs() {
    const file = this._getConfig() || {};
    const user = (file.mcpServers && typeof file.mcpServers === 'object') ? file.mcpServers : {};
    // merge: defaults + user overrides/additions
    const merged = { ...DEFAULT_MCP_SERVERS };
    for (const [k, v] of Object.entries(user)) {
      merged[k] = { ...(merged[k] || {}), ...(v || {}) };
    }
    return merged;
  }

  async _connect(name) {
    if (this._clients.has(name)) return this._clients.get(name);
    const configs = this.serverConfigs();
    const cfg = configs[name] || {};
    if (cfg.enabled === false) throw new Error(`MCP server "${name}" is disabled`);
    const launch = resolveServerLaunch(name, cfg);
    const proc = spawn(launch.command, launch.args, {
      cwd: launch.cwd || process.cwd(),
      env: { ...process.env, ...(launch.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rpc = new JsonRpcStdio(proc);
    // MCP initialize handshake
    await rpc.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'lacli', version: '0.2.12' },
    }, 20000);
    rpc.notify('notifications/initialized', {});
    const entry = { rpc, launch, tools: null, proc };
    this._clients.set(name, entry);
    return entry;
  }

  async listServers() {
    const configs = this.serverConfigs();
    const out = [];
    for (const [name, cfg] of Object.entries(configs)) {
      const row = { name, enabled: cfg.enabled !== false, note: cfg.note || '' };
      try {
        const launch = resolveServerLaunch(name, cfg);
        row.command = [launch.command, ...launch.args].join(' ');
        row.available = true;
      } catch (e) {
        row.available = false;
        row.error = e.message;
      }
      row.connected = this._clients.has(name);
      out.push(row);
    }
    return out;
  }

  async listTools(name) {
    const client = await this._connect(name);
    if (!client.tools) {
      const res = await client.rpc.request('tools/list', {}, 30000);
      client.tools = res.tools || [];
    }
    return client.tools;
  }

  async listAllTools() {
    const configs = this.serverConfigs();
    const result = [];
    for (const [name, cfg] of Object.entries(configs)) {
      if (cfg.enabled === false) continue;
      try {
        const tools = await this.listTools(name);
        for (const t of tools) result.push({ server: name, ...t });
      } catch (e) {
        result.push({ server: name, error: e.message });
      }
    }
    return result;
  }

  async callTool(name, toolName, args = {}) {
    const client = await this._connect(name);
    const res = await client.rpc.request('tools/call', { name: toolName, arguments: args || {} }, 120000);
    // MCP tool result: { content: [{type:'text', text:'...'}], isError? }
    if (res && Array.isArray(res.content)) {
      const text = res.content.map((c) => {
        if (c.type === 'text') return c.text;
        if (c.type === 'image') return `[image ${c.mimeType || ''}]`;
        return JSON.stringify(c);
      }).join('\n');
      if (res.isError) return `Error: ${text}`;
      return text || '(no content)';
    }
    return typeof res === 'string' ? res : JSON.stringify(res, null, 2);
  }

  close(name) {
    if (name) {
      const c = this._clients.get(name);
      if (c) { try { c.rpc.close(); } catch { /* */ } this._clients.delete(name); }
      return;
    }
    for (const n of [...this._clients.keys()]) this.close(n);
  }
}
