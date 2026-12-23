// ---------------------------------------------------------------------------
// LaCLI application: wires terminal, renderer, theme watcher, agent loop,
// commands, and session persistence.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

import { resolve as resolvePath, relative, isAbsolute, sep } from 'node:path';
import { Terminal, LineEditor } from './terminal.js';
import { Renderer, renderMarkdown, visibleWidth } from './renderer.js';
import {
  detectTheme, watchGnomeTheme, paletteFromGnome, paint, RESET, BOLD, DIM, ITALIC, fg, bg,
} from './theme.js';
import { Config, CONFIG_PATH, anthropicKeySource } from './config.js';
import { chatStream, LLMError } from './llm.js';
import { TOOL_DEFS, runTool, setMcpManager } from './tools.js';
import { buildCommands, slashCompleter } from './commands.js';
import { copyToClipboard } from './clipboard.js';
import { McpManager } from './mcp.js';
import { discoverSessions } from './resume.js';

const SYSTEM_PROMPT = `You are LaCLI, a concise terminal coding agent.
You help with coding tasks: reading, writing, editing files, running commands, searching code.
Work directly and efficiently. Prefer small, verifiable steps.
When a task is done, say so briefly. Never pad answers.
Use tools when they help; do not narrate every tool call at length.
Format responses in markdown suitable for a terminal (short lines, code fences).`;

const SESSIONS_DIR = join(homedir(), '.local', 'share', 'lacli', 'sessions');

export class App {
  constructor(opts = {}) {
    this.opts = opts;
    this.cwd = process.cwd();
    this.cfg = new Config();
    this.mcp = new McpManager(() => this.cfg.file || {});
    setMcpManager(this.mcp);
    this.term = new Terminal({ onResize: () => this.renderer?.draw() });
    this.themeMode = opts.theme || detectTheme();
    this.palette = paletteFromGnome(this.themeMode);
    this.renderer = new Renderer(this.term, { palette: this.palette });
    // Default OFF so native GNOME Terminal text selection (highlight -> copy)
    // works. Turn on with Ctrl+P or /mouse on for mouse-wheel scrolling.
    this.mouse = false;
    this.editor = new LineEditor({
      history: [],
      onComplete: (value) => this.complete(value),
    });
    this.commands = buildCommands(this);
    this.slashComplete = slashCompleter(this.commands);
    this.messages = [];
    this.sessionId = randomUUID();
    this.abort = null;
    this.running = false;
    this.transcriptLog = [];
    this.usage = { prompt: 0, completion: 0 };
    this.sessionCandidates = [];
  }

  // --- lifecycle -------------------------------------------------------------

  async start() {
    this.term.enter();
    this.term.hideCursor();
    this.renderer.setPrompt('', 0, { placeholder: this.placeholder() });
    this.updateStatus();

    // Live GNOME theme adaptation (mode, gtk theme, accent, font).
    this.stopThemeWatch = watchGnomeTheme((mode) => {
      if (this.themeOverride) return; // user forced a theme
      this.themeMode = mode;
      this.palette = paletteFromGnome(mode);
      this.renderer.p = this.palette;
      this.renderer.repaintAll();
      this.updateStatus();
    });

    this.term.onKey((ev) => this.onKey(ev));
    await this.loadSession();
    this.updateStatus();
    this.refreshPrompt();

    if (this.opts.initialPrompt) {
      this.onSubmit(this.opts.initialPrompt);
    }
  }

  async stop() {
    this.abort?.abort();
    this.stopThemeWatch?.();
    this.term.exit();
    this.term.write(RESET);
    this.term.showCursor();
    this.term.write('\n');
    process.exit(0);
  }

  placeholder() {
    const m = this.cfg.modelId || 'no model';
    return this.cfg.zen ? '' : `ask anything — /help for commands (${this.cfg.provider} · ${m})`;
  }

  updateStatus() {
    if (this.cfg.zen) { this.renderer.setStatus(''); return; }
    const model = this.cfg.modelId || 'no model';
    const tokens = this.usage.prompt + this.usage.completion;
    const tokenStr = tokens ? ` · ${tokens} tok` : '';
    const approve = this.cfg.autoApprove ? ' · auto-approve' : '';
    const mouse = this.mouse ? '' : ' · select';
    this.renderer.setStatus(`${this.cfg.provider} · ${model} · ${this.themeMode}${tokenStr}${approve}${mouse}`);
  }

  // --- input handling ----------------------------------------------------------

  onKey(ev) {
    // Scrolling works at all times, including while the agent runs.
    if (this.handleScroll(ev.key)) return;

    if (this.running) {
      if (ev.key === 'escape' || ev.key === 'ctrl-c') {
        this.abort?.abort();
        return;
      }
      return; // swallow input while agent works
    }

    const now = Date.now();
    if (ev.key !== 'ctrl-c') this._lastCtrlC = 0;

    switch (ev.key) {
      case 'enter':
        this.onSubmit(this.editor.submit());
        break;
      case 'newline':
        this.editor.newline();
        this.refreshPrompt();
        break;
      case 'tab':
        if (this.editor.completion) this.editor.completeNext();
        this.refreshPrompt();
        break;
      case 'shift-tab':
        if (this.editor.completion) this.editor.completePrev();
        this.refreshPrompt();
        break;
      case 'up': this.editor.historyUp(); this.refreshPrompt(); break;
      case 'down': this.editor.historyDown(); this.refreshPrompt(); break;
      case 'left': this.editor.moveLeft(); this.refreshPrompt(); break;
      case 'right': this.editor.moveRight(); this.refreshPrompt(); break;
      case 'home': this.editor.home(); this.refreshPrompt(); break;
      case 'end': this.editor.end(); this.refreshPrompt(); break;
      case 'word-left': this.editor.moveWordLeft(); this.refreshPrompt(); break;
      case 'word-right': this.editor.moveWordRight(); this.refreshPrompt(); break;
      case 'backspace': this.editor.backspace(); this.refreshPrompt(); break;
      case 'delete': this.editor.delete(); this.refreshPrompt(); break;
      case 'ctrl-u': this.editor.killToStart(); this.refreshPrompt(); break;
      case 'ctrl-k': this.editor.killLine(); this.refreshPrompt(); break;
      case 'ctrl-g': this.renderer.jumpToBottom(); break;
      case 'ctrl-y': this.copyLastAnswer(); break;
      case 'ctrl-p': this.toggleMouse(); break;
      case 'ctrl-l': this.renderer.repaintAll(); break;
      case 'ctrl-c':
        // Double-ctrl-c to quit when the line is empty (aider pattern):
        // first press clears/arms, second within 2s exits. A lone press
        // on a non-empty line just clears the draft.
        if (this.editor.value) {
          this._lastCtrlC = 0;
          this.editor.reset();
          this.refreshPrompt();
        } else if (this._lastCtrlC && (now - this._lastCtrlC) < 2000) {
          this.stop();
        } else {
          this._lastCtrlC = now;
          this.renderer.appendText(paint('dim', '  (ctrl-c again to quit)', this.palette));
        }
        break;
      case 'ctrl-d':
        if (!this.editor.value) this.stop();
        break;
      case 'ctrl-z':
        // Suspend: leave alt screen, send SIGTSTP.
        this.term.exit();
        process.kill(process.pid, 'SIGTSTP');
        break;
      case 'char':
        this.editor.insert(ev.char);
        this.editor.requestCompletion();
        this.refreshPrompt();
        break;
      case 'chars':
        this.editor.insert(ev.text);
        this.editor.requestCompletion();
        this.refreshPrompt();
        break;
      default:
        break;
    }
  }

  handleScroll(key) {
    // Renderer convention: positive delta scrolls up (back into history).
    switch (key) {
      case 'pageup': this.renderer.scrollPage(1); return true;
      case 'pagedown': this.renderer.scrollPage(-1); return true;
      case 'shift-up': this.renderer.scrollBy(1); return true;
      case 'shift-down': this.renderer.scrollBy(-1); return true;
      case 'wheel-up': this.renderer.scrollBy(3); return true;
      case 'wheel-down': this.renderer.scrollBy(-3); return true;
      default: return false;
    }
  }

  refreshPrompt() {
    this.renderer.setPrompt(this.editor.value, this.editor.cursor, { placeholder: this.placeholder() });
    this.renderer.setCompletion(this.editor.completion);
  }

  complete(value) {
    const slash = this.slashComplete(value);
    if (slash.length) return slash;
    return [];
  }

  // --- submission ---------------------------------------------------------------

  async onSubmit(text) {
    const trimmed = text.trim();
    if (!trimmed) { this.refreshPrompt(); return; }

    if (trimmed.startsWith('/')) {
      await this.runCommand(trimmed);
      this.refreshPrompt();
      return;
    }

    this.renderer.append([`${paint('accent', '❯', this.palette, { bold: true })} ${trimmed}`]);
    this.transcriptLog.push({ role: 'user', text: trimmed });
    this.messages.push({ role: 'user', content: trimmed });
    this.refreshPrompt();
    await this.agentLoop();
  }

  async runCommand(input) {
    const parts = input.slice(1).split(/\s+/);
    const name = parts[0].toLowerCase();
    const args = parts.slice(1).join(' ');
    const cmd = this.commands.find((c) => c.name === name);
    if (!cmd) {
      this.renderer.appendText(paint('err', `unknown command: /${name} — try /help`, this.palette));
      return;
    }
    await cmd.run(args);
    this.updateStatus();
    this.saveSession();
  }

  // --- agent loop ----------------------------------------------------------------

  async agentLoop() {
    this.running = true;
    this.abort = new AbortController();
    this.renderer.setBusy(true, 'thinking');

    const maxIterations = 24;
    try {
      for (let i = 0; i < maxIterations; i++) {
        const result = await this.turn();
        if (result === 'done') break;
        if (result === 'interrupted') break;
      }
    } catch (err) {
      this.handleError(err);
    } finally {
      this.running = false;
      this.abort = null;
      this.renderer.setBusy(false);
      this.renderer.endStream();
      this.repairToolCalls();
      this.updateStatus();
      this.saveSession();
      this.refreshPrompt();
    }
  }

  /** Goose-style interrupt repair: an interrupted turn can leave an
   *  assistant tool_call with no tool results, which breaks the next
   *  request. Synthesize error results so the conversation stays valid. */
  repairToolCalls() {
    const last = this.messages[this.messages.length - 1];
    if (last?.role !== 'assistant' || !last.tool_calls?.length) return;
    const answered = new Set(
      this.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id),
    );
    for (const tc of last.tool_calls) {
      if (!answered.has(tc.id)) {
        this.messages.push({
          role: 'tool', tool_call_id: tc.id,
          content: 'Interrupted by the user.',
        });
      }
    }
  }

  async turn() {
    const apiMessages = [
      { role: 'system', content: SYSTEM_PROMPT },
      ...this.messages,
    ];

    let textBuf = '';
    let toolCalls = [];
    let streamed = false;

    try {
      for await (const ev of chatStream(this.cfg, {
        messages: apiMessages,
        tools: TOOL_DEFS,
        signal: this.abort.signal,
      })) {
        if (ev.type === 'text') {
          if (!streamed) { this.renderer.beginStream(); streamed = true; }
          textBuf += ev.text;
          this.renderer.streamChunk(ev.text);
        } else if (ev.type === 'tool_calls') {
          toolCalls.push(...ev.tool_calls);
        } else if (ev.type === 'tool_call') {
          toolCalls.push(ev.tool_call);
        } else if (ev.type === 'usage') {
          this.usage.prompt += ev.usage.prompt_tokens || 0;
          this.usage.completion += ev.usage.completion_tokens || 0;
        }
      }
    } catch (err) {
      if (err.name === 'AbortError') {
        this.renderer.endStream(); // commit partial text before the note
        this.renderer.appendText(paint('dim', '— interrupted —', this.palette, { italic: true }));
        return 'interrupted';
      }
      throw err;
    }

    this.renderer.endStream();
    streamed = false;

    const assistantMsg = { role: 'assistant', content: textBuf || null };
    if (toolCalls.length) assistantMsg.tool_calls = toolCalls;
    this.messages.push(assistantMsg);
    if (textBuf) this.transcriptLog.push({ role: 'assistant', text: textBuf });

    if (!toolCalls.length) return 'done';

    // Execute tools.
    for (const tc of toolCalls) {
      const name = tc.function.name;
      let args;
      try { args = JSON.parse(tc.function.arguments || '{}'); } catch { args = {}; }
      const summary = this.toolSummary(name, args);

      const approved = this.cfg.autoApprove || (await this.confirmTool(name, summary, args));
      if (!approved) {
        this.messages.push({
          role: 'tool', tool_call_id: tc.id,
          content: 'User denied this tool call.',
        });
        this.transcriptLog.push({ role: 'tool', text: `denied: ${summary}` });
        continue;
      }

      this.renderer.append([paint('dim', `  ⚙ ${summary}`, this.palette)]);
      const output = await runTool(name, tc.function.arguments, { cwd: this.cwd });
      const shown = output.length > 600 ? output.slice(0, 600) + '\n…' : output;
      this.renderer.append(shown.split('\n').map((l) => paint('dim', `  │ ${l}`, this.palette)));
      this.transcriptLog.push({ role: 'tool', text: `${summary}\n${shown}` });
      this.messages.push({ role: 'tool', tool_call_id: tc.id, content: output });
    }
    return 'continue';
  }

  toolSummary(name, args) {
    switch (name) {
      case 'read': return `read ${args.path}`;
      case 'write': return `write ${args.path} (${(args.content || '').length} chars)`;
      case 'edit': return `edit ${args.path}`;
      case 'bash': return `bash: ${args.command}`;
      case 'glob': return `glob ${args.pattern}`;
      case 'grep': return `grep /${args.pattern}/`;
      case 'mcp_servers': return 'mcp servers';
      case 'mcp_tools': return `mcp tools ${args.server || ''}`.trim();
      case 'mcp_call': return `mcp ${args.server || ''}.${args.tool || ''}`;
      default: return name;
    }
  }

  _isWithinCwd(targetPath) {
    try {
      const root = resolvePath(this.cwd);
      const target = resolvePath(this.cwd, String(targetPath || ''));
      const rel = relative(root, target);
      return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
    } catch {
      return false;
    }
  }

  async confirmTool(name, summary, args = {}) {
    // Auto-accept: reads everywhere; writes/edits only inside the launch folder.
    if (name === 'read' || name === 'glob' || name === 'grep') return true;
    if ((name === 'write' || name === 'edit') && this._isWithinCwd(args.path)) return true;
    // MCP discovery is read-only.
    if (name === 'mcp_servers' || name === 'mcp_tools') return true;
    if (name === 'mcp_call') {
      const server = String(args.server || '');
      const tool = String(args.tool || '');
      // These configured MCP servers are read-only knowledge/toolbox services.
      // Gate obviously mutating tool names as a safety net.
      const mutating = /(^|_)(store|remember|write|delete|remove|unlink|link|set|put|create|update|install|exec|run)($|_)/i;
      if (['grassgis', 'debtool', 'geovision', 'xerj'].includes(server) && !mutating.test(tool)) return true;
    }
    if (this.cfg.autoApprove) return true;
    // Simple y/N confirmation: temporarily take over the key listener.
    return new Promise((resolveConfirm) => {
      const p = this.palette;
      this.renderer.append([
        `${paint('warn', '  ? ', p, { bold: true })} allow ${paint('fg', summary, p)}? ${paint('dim', '[y/N]', p)}`,
      ]);
      const prev = this.term._listener;
      this.term._listener = (ev) => {
        const yes = ev.key === 'char' && (ev.char === 'y' || ev.char === 'Y');
        const no = ev.key === 'char' && (ev.char === 'n' || ev.char === 'N')
          || ev.key === 'escape' || ev.key === 'enter' || ev.key === 'ctrl-c';
        if (yes || no) {
          this.term._listener = prev;
          resolveConfirm(yes);
        }
      };
    });
  }

  handleError(err) {
    const p = this.palette;
    if (err instanceof LLMError) {
      let msg = err.message;
      if (err.status === 401) msg += ' — check your API key (/provider, env, or config)';
      if (err.status === 429) msg += ' — rate limited, try again shortly';
      this.renderer.appendText(paint('err', `  ✗ ${msg}`, p));
    } else {
      this.renderer.appendText(paint('err', `  ✗ ${err.message}`, p));
    }
    this.transcriptLog.push({ role: 'error', text: err.message });
  }

  // --- commands --------------------------------------------------------------------

  cmdHelp() {
    const p = this.palette;
    const lines = [paint('accent', 'LaCLI', p, { bold: true }), paint('dim', 'unlicensed license · zen terminal agent', p), ''];
    lines.push(paint('fg', 'commands', p, { bold: true }));
    for (const c of this.commands.filter((x) => !x.hidden)) {
      lines.push(`  ${paint('accent', `/${c.name}`.padEnd(12), p)} ${paint('dim', c.description, p)}`);
    }
    lines.push('');
    lines.push(paint('fg', 'keys', p, { bold: true }));
    const keys = [
      ['enter', 'send'], ['alt+enter / ctrl+j', 'newline in prompt'],
      ['tab / shift-tab', 'complete'], ['↑ ↓', 'history'],
      ['pgup / pgdn · wheel', 'scroll transcript'], ['ctrl+g', 'jump to bottom'],
      ['ctrl+y', 'copy last answer'], ['ctrl+p', 'toggle mouse (text select)'],
      ['ctrl+u / ctrl+k', 'cut line'], ['ctrl+l', 'redraw'], ['esc', 'interrupt run'],
      ['ctrl+c (×2) / ctrl+d', 'quit (empty line)'], ['ctrl+z', 'suspend'],
    ];
    for (const [k, d] of keys) {
      lines.push(`  ${paint('accent2', k.padEnd(22), p)} ${paint('dim', d, p)}`);
    }
    lines.push('');
    lines.push(paint('dim', `config: ${CONFIG_PATH}`, p));
    this.renderer.append(lines);
  }

  async cmdModel(args) {
    const p = this.palette;
    args = (args || '').trim();
    if (!args) {
      // Combined catalog: every provider (built-in + user-defined), with
      // openai-compatible servers without a static list auto-detected live.
      const catalog = await this.cfg.listAllModels();
      const lines = [paint('fg', 'models:', p, { bold: true })];
      const byProvider = new Map();
      for (const m of catalog) {
        if (!byProvider.has(m.provider)) byProvider.set(m.provider, []);
        byProvider.get(m.provider).push(m);
      }
      for (const [pid, models] of byProvider) {
        const def = this.cfg.providers[pid];
        const auto = (!def.models || def.models.length === 0)
          ? paint('dim', ' (auto-detected)', p) : '';
        const cur = pid === this.cfg.provider
          ? paint('accent', '●', p) : paint('dim', ' ', p);
        lines.push(` ${cur} ${paint('accent2', pid, p)}${auto}`);
        for (const m of models) {
          const on = (pid === this.cfg.provider && m.id === this.cfg.modelId)
            ? paint('accent', '●', p) : ' ';
          lines.push(`   ${on} ${m.id}${m.label && m.label !== m.id ? paint('dim', ` — ${m.label}`, p) : ''}`);
        }
      }
      if (!byProvider.size) {
        lines.push(paint('dim', '  (none — check /provider, keys, and local servers)', p));
      }
      lines.push(paint('dim', 'switch with: /model <id>', p));
      this.renderer.append(lines);
      return;
    }

    // Accept "/model <id>" or "/model <provider> <id>" (explicit, no ambiguity).
    const parts = args.split(/\s+/);
    if (parts.length >= 2 && this.cfg.providers[parts[0]]) {
      const pid = parts[0];
      const modelId = parts.slice(1).join(' ');
      const wasProvider = this.cfg.provider;
      if (pid !== wasProvider) this.cfg.setProvider(pid, modelId);
      else this.cfg.setModel(modelId);
      const note = pid !== wasProvider ? paint('dim', ` (provider → ${pid})`, p) : '';
      this.renderer.appendText(paint('accent2', `  model → ${modelId}${note}`, p));
      this.updateStatus();
      return;
    }

    // Resolve the id across providers; prefer current provider.
    const catalog = await this.cfg.listAllModels();
    let matches = catalog.filter((m) => m.id === args);
    if (!matches.length) {
      // Scan static defs directly (robust when catalog missed it).
      for (const [pid, def] of Object.entries(this.cfg.providers)) {
        if ((def.models || []).some((m) => (m.id || m) === args)) matches.push({ id: args, provider: pid });
      }
    }
    const current = matches.find((m) => m.provider === this.cfg.provider);
    const target = current || matches[0];

    // If not in any known list, keep it on the current provider (lets private
    // provider/model ids work even when offline / not listed).
    if (!target) {
      this.cfg.setModel(args);
      this.renderer.appendText(paint('accent2', `  model → ${args}`, p));
      this.updateStatus();
      return;
    }

    const pid = target.provider;
    const wasProvider = this.cfg.provider;
    if (pid !== wasProvider) this.cfg.setProvider(pid, args);
    else this.cfg.setModel(args);
    const note = pid !== wasProvider ? paint('dim', ` (provider → ${pid})`, p) : '';
    this.renderer.appendText(paint('accent2', `  model → ${args}${note}`, p));
    this.updateStatus();
  }

  async cmdProvider(args) {
    const p = this.palette;
    if (!args) {
      const lines = [paint('fg', 'providers:', p, { bold: true })];
      for (const [id, def] of Object.entries(this.cfg.providers)) {
        const cur = id === this.cfg.provider ? paint('accent', '●', p) : ' ';
        let note = '';
        if (id === 'anthropic') {
          const src = anthropicKeySource();
          note = src ? ` (key: ${src})` : ' (no API key — set ANTHROPIC_API_KEY)';
        } else if ((def.apiKeyEnv || []).length > 0 && !(def.apiKeyEnv || []).some((e) => process.env[e])) {
          // May still be resolvable from files/opencode auth; only warn for env-only providers.
          if (id !== 'ollama') note = ' (no env key)';
        }
        lines.push(` ${cur} ${id.padEnd(12)} ${paint('dim', def.name + note, p)}`);
      }
      lines.push(paint('dim', 'switch with: /provider <name>', p));
      this.renderer.append(lines);
      return;
    }
    try {
      this.cfg.setProvider(args);
      this.renderer.appendText(paint('accent2', `  provider → ${args} · model → ${this.cfg.modelId}`, p));
    } catch (err) {
      this.renderer.appendText(paint('err', `  ${err.message}`, p));
    }
    this.updateStatus();
  }

  cmdClear() {
    this.messages = [];
    this.transcriptLog = [];
    this.renderer.clearTranscript();
  }

  cmdZen() {
    this.cfg.setZen(!this.cfg.zen);
    this.renderer.appendText(paint('dim', this.cfg.zen ? '  zen on' : '  zen off', this.palette));
    this.updateStatus();
    this.refreshPrompt();
  }

  _themeDetails(p) {
    const parts = [];
    if (p.gtkTheme) parts.push(p.gtkTheme);
    if (p.accentName) parts.push(`accent ${p.accentName}`);
    if (p.monospaceFont) parts.push(p.monospaceFont);
    parts.push(`fg ${p.fg}  accent ${p.accent}  bg ${p.bg}`);
    return parts.join(' · ');
  }

  cmdTheme(args) {
    const mode = (args || 'auto').toLowerCase();
    if (mode === 'auto') {
      this.themeOverride = null;
      const detected = detectTheme();
      this.themeMode = detected;
      this.palette = paletteFromGnome(detected);
      this.renderer.setTheme(detected);
      this.renderer.p = this.palette;
      this.renderer.appendText(paint('dim', `  theme → auto (${detected})`, this.palette));
      this.renderer.appendText(paint('dim', `  ${this._themeDetails(this.palette)}`, this.palette));
    } else if (mode === 'dark' || mode === 'light') {
      this.themeOverride = mode;
      this.themeMode = mode;
      this.palette = paletteFromGnome(mode);
      this.renderer.setTheme(mode);
      this.renderer.p = this.palette;
      this.renderer.appendText(paint('dim', `  theme → ${mode} (forced)`, this.palette));
      this.renderer.appendText(paint('dim', `  ${this._themeDetails(this.palette)}`, this.palette));
    } else {
      this.renderer.appendText(paint('err', '  usage: /theme auto|dark|light', this.palette));
    }
    this.updateStatus();
  }

  toggleMouse() {
    this.mouse = !this.mouse;
    this.term.setMouse(this.mouse);
    this.renderer.appendText(
      this.mouse
        ? paint('dim', '  mouse on (wheel scroll; native text selection disabled)', this.palette)
        : paint('dim', '  mouse off (native text selection enabled; use PgUp/PgDn to scroll)', this.palette),
    );
    this.updateStatus();
  }

  cmdMouse(args) {
    const a = (args || '').trim().toLowerCase();
    if (a === 'on') { this.mouse = true; this.term.setMouse(true); this.renderer.appendText(paint('dim', '  mouse on (wheel scroll; native text selection disabled)', this.palette)); this.updateStatus(); return; }
    if (a === 'off') { this.mouse = false; this.term.setMouse(false); this.renderer.appendText(paint('dim', '  mouse off (native text selection enabled; use PgUp/PgDn to scroll)', this.palette)); this.updateStatus(); return; }
    this.toggleMouse();
  }

  async cmdMcp(args) {
    const p = this.palette;
    const a = (args || '').trim();
    if (!a || a === 'list') {
      const servers = await this.mcp.listServers();
      const lines = [paint('fg', 'MCP servers:', p, { bold: true })];
      for (const s of servers) {
        const st = !s.enabled ? paint('dim', 'disabled', p)
          : s.connected ? paint('accent', 'connected', p)
          : s.available ? paint('accent2', 'available', p)
          : paint('err', 'unavailable', p);
        lines.push(`  ${paint('accent', s.name.padEnd(12), p)} ${st}  ${paint('dim', s.note || '', p)}`);
        if (s.command) lines.push(`    ${paint('dim', s.command, p)}`);
        if (s.error) lines.push(`    ${paint('err', s.error, p)}`);
      }
      lines.push('');
      lines.push(paint('dim', '  /mcp tools <server>        list tools', p));
      lines.push(paint('dim', '  /mcp call <server> <tool> <json-args?>  call a tool', p));
      lines.push(paint('dim', '  (The agent can also use these automatically via mcp_* tools.)', p));
      this.renderer.append(lines);
      return;
    }
    const parts = a.split(/\s+/);
    const sub = parts[0];
    if (sub === 'tools') {
      const name = parts[1];
      if (!name) { this.renderer.appendText(paint('err', '  usage: /mcp tools <server>', p)); return; }
      this.renderer.appendText(paint('dim', `  listing tools from ${name}…`, p));
      try {
        const tools = await this.mcp.listTools(name);
        const lines = [paint('fg', `${name} tools (${tools.length}):`, p, { bold: true })];
        for (const t of tools) {
          lines.push(`  ${paint('accent', t.name, p)} ${paint('dim', t.description || '', p)}`);
        }
        this.renderer.append(lines);
      } catch (e) {
        this.renderer.appendText(paint('err', `  ${e.message}`, p));
      }
      return;
    }
    if (sub === 'call') {
      const name = parts[1];
      const tool = parts[2];
      if (!name || !tool) { this.renderer.appendText(paint('err', '  usage: /mcp call <server> <tool> <json-args?>', p)); return; }
      const jsonStr = a.slice(a.indexOf(tool) + tool.length).trim();
      let toolArgs = {};
      if (jsonStr) {
        try { toolArgs = JSON.parse(jsonStr); } catch (e) { this.renderer.appendText(paint('err', `  bad JSON args: ${e.message}`, p)); return; }
      }
      this.renderer.appendText(paint('dim', `  calling ${name}.${tool}…`, p));
      try {
        const res = await this.mcp.callTool(name, tool, toolArgs);
        this.renderer.appendText(paint('fg', String(res), p));
      } catch (e) {
        this.renderer.appendText(paint('err', `  ${e.message}`, p));
      }
      return;
    }
    this.renderer.appendText(paint('err', '  usage: /mcp [list|tools <server>|call <server> <tool> <json>]', p));
  }

  copyLastAnswer() {
    // Copy the last assistant message to the system clipboard.
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
        const res = copyToClipboard(m.content);
        if (res.ok) {
          this.renderer.appendText(paint('dim', `  copied last answer to clipboard (${res.via})`, this.palette));
        } else {
          this.renderer.appendText(paint('err', '  could not copy to clipboard (install wl-copy/xclip/xsel)', this.palette));
        }
        return;
      }
    }
    this.renderer.appendText(paint('dim', '  nothing to copy yet', this.palette));
  }

  async cmdCopy() {
    this.copyLastAnswer();
  }

  async cmdCompact() {
    if (this.messages.length < 4) {
      this.renderer.appendText(paint('dim', '  nothing to compact', this.palette));
      return;
    }
    this.renderer.appendText(paint('dim', '  compacting…', this.palette));
    const keep = this.messages.slice(-6);
    const old = this.messages.slice(0, -6);
    const summaryReq = [
      { role: 'system', content: 'Summarize the conversation so far in under 200 words, preserving decisions, file paths, and code context. Output only the summary.' },
      ...old,
    ];
    try {
      let summary = '';
      for await (const ev of chatStream(this.cfg, { messages: summaryReq, signal: this.abort?.signal })) {
        if (ev.type === 'text') summary += ev.text;
      }
      this.messages = [{ role: 'user', content: `[Conversation summary]\n${summary}` }, ...keep];
      this.renderer.appendText(paint('accent2', `  compacted ${old.length} messages → summary`, this.palette));
    } catch (err) {
      this.renderer.appendText(paint('err', `  compact failed: ${err.message}`, this.palette));
    }
  }

  cmdSave(args) {
    const p = this.palette;
    const file = args || join(homedir(), `lacli-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.md`);
    const md = this.transcriptLog
      .map((e) => `## ${e.role}\n\n${e.text}\n`)
      .join('\n');
    try {
      writeFileSync(file, `# LaCLI session ${this.sessionId}\n\n${md}`, 'utf8');
      this.renderer.appendText(paint('accent2', `  saved → ${file}`, p));
    } catch (err) {
      this.renderer.appendText(paint('err', `  save failed: ${err.message}`, p));
    }
  }

  cmdApprove() {
    this.cfg.setAutoApprove(!this.cfg.autoApprove);
    this.renderer.appendText(paint('dim', this.cfg.autoApprove ? '  auto-approve ON' : '  auto-approve off', this.palette));
  }

  cmdCwd() {
    this.renderer.appendText(paint('dim', `  ${this.cwd}`, this.palette));
  }

  async cmdSessions() {
    const p = this.palette;
    this.sessionCandidates = await discoverSessions(this.cwd, SESSIONS_DIR);
    if (!this.sessionCandidates.length) {
      this.renderer.appendText(paint('dim', `  no previous agent sessions for ${this.cwd}`, p));
      return;
    }
    const counts = {};
    for (const c of this.sessionCandidates) counts[c.source] = (counts[c.source] || 0) + 1;
    const summary = Object.entries(counts).map(([k, n]) => `${k}:${n}`).join('  ');
    const lines = [
      paint('fg', `previous sessions in ${this.cwd}:`, p, { bold: true }),
      paint('dim', `  ${summary} (${this.sessionCandidates.length} total)`, p),
    ];
    for (const c of this.sessionCandidates.slice(0, 25)) {
      const when = (c.updated || '?').slice(0, 16).replace('T', ' ');
      lines.push(`  ${paint('accent', c.source.padEnd(9), p)} ${paint('dim', when, p)}  ${paint('fg', String(c.title).slice(0, 70), p)}`);
    }
    lines.push(paint('dim', '  resume with: /resume [source|id]  or launch: lacli -c', p));
    this.renderer.append(lines);
  }

  async cmdResume(args) {
    await this.loadSessionFromArg(args);
  }

  async loadSessionFromArg(filter) {
    const p = this.palette;
    if (!this.sessionCandidates.length) {
      this.sessionCandidates = await discoverSessions(this.cwd, SESSIONS_DIR);
    }
    const f = (filter || '').trim().toLowerCase();
    const pool = f
      ? this.sessionCandidates.filter((c) => c.source === f || String(c.id).toLowerCase().includes(f))
      : this.sessionCandidates;
    for (const c of pool) {
      try {
        const data = await c.load();
        if (data.messages?.length) {
          this.applySession(c, data);
          return;
        }
      } catch { /* try next */ }
    }
    this.renderer.appendText(paint('err', `  no resumable session${f ? ` matching "${f}"` : ''} for ${this.cwd}`, p));
  }

  // --- session persistence -----------------------------------------------------------

  sessionFile() {
    return join(SESSIONS_DIR, `${this.sessionId}.json`);
  }

  saveSession() {
    try {
      mkdirSync(SESSIONS_DIR, { recursive: true });
      writeFileSync(this.sessionFile(), JSON.stringify({
        id: this.sessionId,
        cwd: this.cwd,
        messages: this.messages,
        transcript: this.transcriptLog,
        usage: this.usage,
        updated: new Date().toISOString(),
      }), 'utf8');
    } catch { /* best effort */ }
  }

  /** Apply a session loaded from any supported agent/cache. */
  applySession(candidate, data) {
    this.messages = data.messages || [];
    this.transcriptLog = data.transcript?.length
      ? data.transcript
      : this.messages
        .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .map((m) => ({ role: m.role, text: m.content }));
    this.usage = data.usage || { prompt: 0, completion: 0 };
    if (candidate.source === 'lacli' && data.id) this.sessionId = data.id;

    // Replay the visible tail of the transcript (capped so startup stays fast).
    let shown = 0;
    for (const e of this.transcriptLog.slice(-60)) {
      if (shown > 32_000) break;
      if (e.role === 'user') {
        shown += (e.text || '').length;
        this.renderer.append([`${paint('accent', '❯', this.palette, { bold: true })} ${e.text}`]);
      } else if (e.role === 'assistant') {
        shown += (e.text || '').length;
        this.renderer.append(renderMarkdown(e.text, this.palette));
      }
    }
    const p = this.palette;
    const ago = candidate.updated ? candidate.updated.slice(0, 16).replace('T', ' ') : '?';
    this.renderer.appendText(paint('dim',
      `— resumed ${candidate.source} · ${String(candidate.id).slice(0, 12)} · ${ago} · ${this.messages.length} msgs —`, p));
    this.updateStatus();
  }

  /** Find previous Vibe/Claude/OpenCode/Goose/Aider/LaCLI sessions for cwd
   *  and continue from the freshest one when --continue/-c/--resume/-r is set
   *  (or when config.autoResume is enabled). */
  async loadSession() {
    const opt = this.opts.resume || this.opts.continue;
    const auto = this.opts.noResume ? false : Boolean(this.cfg.file?.autoResume);
    if (!opt && !auto) return;
    const filter = typeof opt === 'string' ? opt.toLowerCase() : null;

    try {
      this.sessionCandidates = await discoverSessions(this.cwd, SESSIONS_DIR);
      const pool = filter
        ? this.sessionCandidates.filter((c) => c.source === filter
          || String(c.id).toLowerCase().includes(filter))
        : this.sessionCandidates;
      for (const c of pool) {
        try {
          const data = await c.load();
          if (data.messages?.length) {
            this.applySession(c, data);
            return;
          }
        } catch { /* try next */ }
      }
      if (filter) {
        this.renderer.appendText(paint('dim', `  no resumable session matching "${filter}" in ${this.cwd}`, this.palette));
      } else {
        this.renderer.appendText(paint('dim', `  no previous agent sessions found for ${this.cwd}`, this.palette));
      }
    } catch (err) {
      this.renderer.appendText(paint('dim', `  resume scan failed: ${err.message}`, this.palette));
    }
  }

  quit() {
    this.saveSession();
    this.stop();
  }
}

const RESUME_SOURCES = new Set(['lacli', 'vibe', 'claude', 'opencode', 'goose', 'aider']);

/** Parse CLI arguments without launching the TUI (exported for tests). */
export function parseArgs(argv) {
  const opts = {};
  let theme = null;
  const promptParts = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--continue' || a === '-c' || a === '--resume' || a === '-r') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-') && (RESUME_SOURCES.has(next.toLowerCase()) || /^(ses_|[0-9a-f]{8}-)/i.test(next))) {
        opts.resume = next;
        i++;
      } else {
        opts.resume = true;
      }
    } else if (a.startsWith('--continue=') || a.startsWith('--resume=')) {
      opts.resume = a.split('=').slice(1).join('=');
    } else if (a === '--no-resume' || a === '--fresh') {
      opts.noResume = true;
      opts.resume = false;
    } else if (a === '--theme') {
      theme = argv[++i];
    } else if (a.startsWith('--theme=')) {
      theme = a.slice('--theme='.length);
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else if (!a.startsWith('-')) {
      promptParts.push(a);
    }
  }
  if (promptParts.length) opts.initialPrompt = promptParts.join(' ');
  if (theme) opts.theme = theme;
  return opts;
}

export async function startApp(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(
      'lacli — zen terminal coding agent\n\n'
      + 'usage: lacli [prompt] [--continue|-c|--resume|-r [source]] [--no-resume] [--theme dark|light]\n\n'
      + '  -c, --continue, -r, --resume   resume latest previous session in this folder\n'
      + '                                 (LaCLI, Vibe, Claude Code, OpenCode, Goose, Aider)\n'
      + '  --resume opencode              pick a specific agent by source\n'
      + '  --no-resume                    ignore config.autoResume\n',
    );
    return;
  }
  const app = new App(opts);
  await app.start();
}