// ---------------------------------------------------------------------------
// Commands that show or switch something and do not involve the agent.
// ---------------------------------------------------------------------------

import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { copyToClipboard } from './clipboard.js';
import { CONFIG_PATH, EFFORTS, anthropicKeySource } from './config.js';
import { detectTheme, paletteFromGnome, paint } from './theme.js';

export const Panels = (Base) => class extends Base {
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
      ['ctrl+t', 'roll up / expand tool details'],
      ['shift+tab', 'mode: guarded → auto → plan'],
      ['ctrl+a', 'accept everything this session / back'],
      ['enter (while running)', 'tell the agent, it reads it at the next step'],
      ['ctrl+u / ctrl+k', 'cut line'], ['ctrl+l', 'redraw'], ['esc', 'interrupt run'],
      ['ctrl+c (×2) / ctrl+d', 'quit (empty line)'], ['ctrl+z', 'suspend'],
      [':q / :wq / :x / :h', 'vim-style ex commands (also :mode plan)'],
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

  /** Roll up or expand tool output details (/details [on|off|last]). */
  cmdDetails(args) {
    const a = (args || '').trim().toLowerCase();
    const p = this.palette;
    if (a === 'last') {
      if (this.renderer.toggleLastTool()) {
        this.renderer.appendText(paint('dim', '  last tool output toggled', p));
      } else {
        this.renderer.appendText(paint('dim', '  no tool output yet', p));
      }
      return;
    }
    const on = a === 'on' ? true : a === 'off' ? false : !this.details;
    this.details = on;
    this.renderer.setDetails(on);
    this.renderer.appendText(paint('dim',
      on ? '  details expanded (/details off or ctrl+t to roll up)' : '  details rolled up (/details or ctrl+t to expand)', p));
    this.updateStatus();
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

  cmdEffort(args) {
    const level = (args || '').trim().toLowerCase();
    const say = (role, s) => this.renderer.appendText(paint(role, `  ${s}`, this.palette));
    if (level && level !== 'default' && !EFFORTS.includes(level)) { say('err', `usage: /effort ${EFFORTS.join('|')}|default`); return; }
    if (level) this.cfg.setEffort(level === 'default' ? null : level);
    say('dim', `effort: ${this.cfg.effort || 'default of the provider'}`);
  }

  /** /undo and /redo: take back what the last message changed, or do it again. */
  cmdUndo(redo = false) {
    const p = this.palette;
    const res = redo ? this.undo.forward() : this.undo.back();
    if (!res) {
      const off = this.snapshots && !this.snapshots.off ? '' : ' (changes made by shell commands are not tracked here)';
      this.renderer.appendText(paint('dim', `  nothing to ${redo ? 'redo' : `undo${off}`}`, p));
      return;
    }
    const lines = [paint('accent2', `  ${redo ? 'done again' : 'undone'}: ${res.label.split('\n')[0].slice(0, 100)}`, p)];
    const list = (role, what, files) => {
      for (const f of files.slice(0, 20)) lines.push(paint(role, `    ${what} ${f}`, p));
      if (files.length > 20) lines.push(paint(role, `    ${what} ${files.length - 20} more`, p));
    };
    list('dim', 'restored', res.restored);
    list('dim', 'removed', res.removed);
    list('warn', 'left alone, something else changed it too:', res.skipped);
    list('warn', 'left alone, too large to keep a copy:', res.missed);
    const back = [...res.restored, ...res.removed];
    if (back.length && !redo) lines.push(paint('dim', '    /redo brings the changes back', p));
    this.renderer.append(lines);
    if (!back.length) return;
    const some = `${back.slice(0, 50).join(', ')}${back.length > 50 ? ` and ${back.length - 50} more` : ''}`;
    this.addNote(redo
      ? `[Automatic message from LaCLI] The user brought your changes back that they had undone: ${some}.`
      : `[Automatic message from LaCLI] The user undid your changes to: ${some}. These files are as they were before.`);
  }

  async cmdCopy() {
    this.copyLastAnswer();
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

  cmdCwd() {
    this.renderer.appendText(paint('dim', `  ${this.cwd}`, this.palette));
  }
};
