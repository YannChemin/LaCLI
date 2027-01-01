// ---------------------------------------------------------------------------
// Keeping the conversation inside the model's context window.
//
// Three steps, the cheapest first (as opencode and goose do):
// empty old tool output; summarize the older part into a structured handover
// and keep the recent part word for word; and only when the server refuses the
// prompt and no summary can be had, drop the oldest messages.
//
// What the user asked for is never left to the summary: it is quoted.
// ---------------------------------------------------------------------------

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { chatStream } from './llm.js';
import { paint } from './theme.js';
import {
  estimateTokens, contextWindowFor, shouldCompact, formatTokens, compactCeiling, pruneToolOutput, DEFAULT_CONTEXT,
} from './context.js';

/** Windows that servers stated, kept so each session need not learn them by
 *  failing once. Forgotten after a while: an alias may move to another model. */
const WINDOWS_FILE = join(homedir(), '.local', 'share', 'lacli', 'windows.json');
const WINDOW_TTL = 14 * 24 * 3600_000;

/** Tokens of recent conversation kept word for word beside a summary. */
const KEEP_RECENT = 15_000;
/** Failed automatic summaries before LaCLI stops trying until the next message. */
const MAX_FAILED = 2;

const HEADINGS = ['Objective', 'Requirements', 'Decisions', 'Done', 'In progress', 'Blocked', 'Next steps', 'Files', 'Facts'];

/** What a summary has to contain: a handover to someone who takes the work
 *  over at this point and has read nothing. */
function summaryRequest({ update, focus }) {
  return `${update
    ? 'Update the handover at the start of this conversation with everything that happened since. Newer facts win; drop what is settled and no longer needed.'
    : 'Write a handover of this conversation for a colleague who takes over the work now and has not read it.'}
Use exactly these headings, with short bullets, and write "(none)" where there is nothing:

## Objective
what the user wants in the end
## Requirements
limits, preferences and wishes the user stated, in their words
## Decisions
what was decided and why, including what was rejected
## Done
what is finished and how it was checked
## In progress
what was being worked on at this very moment, and how far it is
## Blocked
problems still open, with the exact error text
## Next steps
the next actions, in order
## Files
paths that matter, each with what was changed or why it is needed
## Facts
commands that work, names, numbers, versions and findings that cannot be read from the files

Keep exact paths, identifiers, commands and error messages. Leave out what can be read again from the files. Do not continue the work and do not call tools: answer with the handover only.${
  focus ? `\nThe user asks to keep in particular: ${focus}` : ''}`;
}

const isHandover = (text) => HEADINGS.filter((h) => new RegExp(`^#+ *${h}`, 'im').test(text)).length >= 3;

/** A plain-text digest of the turns being summarized, for when the messages
 *  cannot be sent as they are. Each turn is clipped and the oldest go first. */
export function shrinkForSummary(messages, budget) {
  const lines = messages.map((m) => {
    let text = typeof m?.content === 'string' ? m.content : '';
    const calls = (m?.tool_calls || [])
      .map((tc) => `${tc?.function?.name}(${tc?.function?.arguments || ''})`);
    if (calls.length) text = `${text}${text ? '\n' : ''}[calls: ${calls.join(', ')}]`;
    if (m?.role === 'tool') text = text ? `[result] ${text}` : '[result]';
    if (text.length > 1200) text = `${text.slice(0, 1200)}…`;
    return `${m?.role || 'note'}: ${text}`;
  });
  // The newest turns are the ones a summary must not fudge, so keep those and
  // drop the oldest until the request fits the budget.
  while (lines.length > 1 && estimateTokens([{ role: 'user', content: lines.join('\n') }]) > budget) {
    lines.shift();
  }
  return lines;
}

export const Compaction = (Base) => class extends Base {
  /** The window to measure against, in tokens: `"contextWindow"` in the config
   *  says so, then a number the server stated for this exact model, then the
   *  table for the model id. 0 means unknown, and then nothing is compacted
   *  before the server says that the prompt is too long. */
  refreshWindow() {
    const id = this.cfg.modelId || '';
    if (id === this.ctx.model) return;
    this.ctx.model = id;
    this.ctx.reported = 0; // a different model counted a different prompt
    this.ctx.reportedAt = 0;
    this.ctx.overhead = 0;
    const forced = this.cfg.contextWindowOverride;
    const learned = this.ctxKnown[id] || this.storedWindow() || 0;
    const table = contextWindowFor(id, this.cfg.provider === 'ollama' ? DEFAULT_CONTEXT : 0);
    this.ctx.window = forced || learned || table;
    this.ctx.source = forced ? 'config' : learned ? 'server' : table ? 'table' : 'unknown';
  }

  /** Ask the server for the window, once per model, without holding anyone up. */
  async discoverWindow() {
    const id = this.cfg.modelId || '';
    if (!id || this.windowAsked === id || !this.cfg.discoverWindow) return;
    this.windowAsked = id;
    const tokens = await this.cfg.discoverWindow();
    if (tokens && id === this.cfg.modelId) { this.learnWindow(tokens); this.updateStatus(); }
    // Ollama only answers once the model is loaded: ask again next time.
    if (!tokens && this.cfg.provider === 'ollama') this.windowAsked = null;
  }

  storedWindow() {
    if (!this.windowsFile) return 0;
    try {
      const w = JSON.parse(readFileSync(this.windowsFile, 'utf8'))[`${this.cfg.provider}/${this.cfg.modelId}`];
      return w && Date.now() - w.at < WINDOW_TTL ? w.tokens : 0;
    } catch { return 0; }
  }

  /** Remember a limit a server stated for the current model. Returns true when
   *  the number is new, which is when it is worth saying so out loud. */
  learnWindow(tokens, { store = true } = {}) {
    const n = Number(tokens) || 0;
    if (n < 512) return false;
    const id = this.cfg.modelId || '';
    const isNew = this.ctxKnown[id] !== n;
    this.ctxKnown[id] = n;
    if (isNew && !this.cfg.contextWindowOverride) {
      this.ctx.window = n;
      this.ctx.source = 'server';
    }
    if (isNew && store && this.windowsFile) {
      try {
        let all = {};
        try { all = JSON.parse(readFileSync(this.windowsFile, 'utf8')); } catch { /* first one */ }
        all[`${this.cfg.provider}/${id}`] = { tokens: n, at: Date.now() };
        mkdirSync(dirname(this.windowsFile), { recursive: true });
        writeFileSync(this.windowsFile, JSON.stringify(all, null, 2), 'utf8');
      } catch { /* only costs a second lesson */ }
    }
    return isNew;
  }

  /** Roughly what the next request would carry: what the server last counted
   *  for a prompt of this shape, plus everything appended to the transcript
   *  since it counted. */
  contextUsed() {
    this.refreshWindow();
    const est = estimateTokens(this.messages) + this.ctx.overhead;
    if (!this.ctx.reported) return est;
    const cut = Math.min(Math.max(this.ctx.reportedAt, 0), this.messages.length);
    return Math.max(est, this.ctx.reported + estimateTokens(this.messages.slice(cut)));
  }

  /** Fraction of the window in use. */
  contextFill() {
    this.refreshWindow();
    return this.ctx.window > 0 ? this.contextUsed() / this.ctx.window : 0;
  }

  resetContextCounters() {
    this.ctx.reported = 0;
    this.ctx.reportedAt = 0;
    this.ctx.overhead = 0;
  }

  /** Is it time to make room? */
  autoCompactDue() {
    if (!this.cfg.autoCompact) return false;
    return shouldCompact({
      used: this.contextUsed(),
      window: this.ctx.window,
      at: this.cfg.compactAt,
      messages: this.messages.length,
    });
  }

  /** Before a request: make room if it is time, the cheapest way that helps. */
  async makeRoom() {
    if (!this.autoCompactDue()) return;
    const ceiling = compactCeiling(this.ctx.window, this.cfg.compactAt);
    const used = this.contextUsed();
    const saved = pruneToolOutput(this.messages, {
      protect: Math.min(40_000, Math.floor(this.ctx.window * 0.2)), atLeast: Math.min(20_000, Math.floor(this.ctx.window * 0.1)),
    });
    if (saved) {
      this.ctx.reported = Math.max(0, this.ctx.reported - saved);
      this.renderer.appendText(paint('dim', `  ⋯ removed ${formatTokens(saved)} tokens of old tool output from the context`, this.palette));
      // Only when it lasts a while: every change costs the server its cache.
      if (used - saved < ceiling * 0.75) { this.updateStatus(); return; }
    }
    if ((this.compactFailures || 0) < MAX_FAILED) await this.compact({ auto: true });
  }

  /** The user's own messages, newest last, for the handover. */
  userWords(limit = 6000) {
    const said = this.transcriptLog.filter((e) => e.role === 'user' && !/^(continue|go on|go ahead|ok|yes|y)\W*$/i.test(e.text))
      .map((e) => `- ${e.text.length > 1500 ? `${e.text.slice(0, 1500)}…` : e.text}`);
    const out = [];
    for (let size = 0; said.length; out.unshift(said.pop())) {
      size += said.at(-1).length;
      if (size > limit && out.length) break;
    }
    return out.join('\n');
  }

  /** Summarize the older turns into one message, keeping the recent tail.
   *  `auto`: started by LaCLI. `overflow`: the server has refused the prompt,
   *  so room must be made even when the summary fails. */
  async compact({ auto = false, overflow = false, focus = '' } = {}) {
    const p = this.palette;
    const say = (role, text) => this.renderer.appendText(paint(role, text, p));
    if (this.messages.length < 4) {
      if (!auto) say('dim', '  nothing to compact');
      return false;
    }
    this.refreshWindow();
    const window = this.ctx.window || Math.max(this.contextUsed(), DEFAULT_CONTEXT);
    // Keep the recent part the work is happening in, and never all of it.
    const room = Math.min(KEEP_RECENT, window * 0.25);
    let keep = 1;
    while (keep < this.messages.length - 1 && estimateTokens(this.messages.slice(-keep - 1)) <= room) keep += 1;
    while (keep > 1 && this.tailStart(keep) === 0) keep -= 1;
    const at = this.tailStart(keep);
    const old = this.messages.slice(0, at);
    const tail = this.messages.slice(at);
    if (!old.length) {
      if (!auto) say('dim', '  nothing to compact');
      return false;
    }
    const before = this.contextUsed();
    say('dim', auto
      ? `  ⋯ context at ${formatTokens(before)} of ${formatTokens(window)} tokens — writing a handover…`
      : '  ⋯ writing a handover of the conversation…');
    this.renderer.setBusy?.(true, 'compacting');
    const update = String(this.messages[0]?.content).startsWith('[Conversation summary]');
    const request = summaryRequest({ update, focus });
    try {
      // First as the conversation stands: the model has just read all of it,
      // so the server can answer from its cache. Then as a digest.
      let summary = '';
      if (!overflow && before < window * 0.95) summary = await this.askQuietly(request).catch((err) => this.orAbort(err));
      if (!isHandover(summary)) {
        const digest = shrinkForSummary(this.messages, Math.max(4096, Math.floor(window * 0.5)));
        summary = await this.askQuietly(`${request}\n\n[The conversation]\n${digest.join('\n')}`, { alone: true });
      }
      if (!summary.trim()) throw new Error('the model returned an empty summary');
      this.replaceOld(`[Conversation summary]\nThe earlier part of this conversation was replaced by this handover. Carry on from it as if nothing had happened, without mentioning it.\n\n${summary.trim()}`, tail);
      this.compactFailures = 0;
      say('accent2', `  compacted: ${formatTokens(before)} → ${formatTokens(this.contextUsed())} tokens, the last ${tail.length} messages kept word for word`);
      this.updateStatus();
      return true;
    } catch (err) {
      if (err.name === 'AbortError' || this.abort?.signal.aborted) throw err;
      this.compactFailures = (this.compactFailures || 0) + 1;
      say('err', `  compact failed: ${err.message}`);
      if (!overflow) return false; // it still fits: nothing has to be thrown away
      this.replaceOld(`[${old.length} earlier messages were trimmed to fit the model's context window; their content is no longer available.]`, tail);
      say('dim', `  ⋯ dropped ${old.length} old messages to fit ${formatTokens(window)} tokens`);
      this.updateStatus();
      return true;
    } finally {
      this.renderer.setBusy?.(Boolean(this.running), 'thinking');
    }
  }

  /** Put `text` in place of the old messages, with the user's requests quoted. */
  replaceOld(text, tail) {
    const words = this.userWords();
    const first = { role: 'user', content: words ? `${text}\n\n## The user's messages, word for word\n${words}` : text };
    // Two user messages in a row are refused by some chat templates.
    if (tail[0]?.role === 'user') {
      first.content += `\n\n[The conversation goes on here]\n${tail[0].content}`;
      tail = tail.slice(1);
    }
    this.messages = [first, ...tail];
    this.resetContextCounters();
  }

  orAbort(err) {
    if (err.name === 'AbortError' || this.abort?.signal.aborted) throw err;
    return '';
  }

  /** One request whose answer is for LaCLI, not for the screen. It follows the
   *  conversation unless `alone`; nothing of it is kept. */
  async askQuietly(text, { alone = false } = {}) {
    const messages = alone ? [{ role: 'user', content: text }] : structuredClone(this.messages);
    if (!alone) this.addNote(text, messages);
    const { system, tools } = this.requestFrame();
    let answer = '';
    for await (const ev of chatStream(this.cfg, {
      // Same opening and tools as every other request, which is what a prompt
      // cache matches on. A tool call in the answer is simply not run.
      messages: alone ? messages : [system, ...messages], tools: alone ? undefined : tools, signal: this.abort?.signal,
    })) {
      if (ev.type === 'text') answer += ev.text;
      if (ev.type === 'usage') {
        this.usage.prompt += ev.usage.prompt_tokens || 0;
        this.usage.completion += ev.usage.completion_tokens || 0;
        this.usage.cached = (this.usage.cached || 0) + (ev.usage.cached_tokens || 0);
      }
    }
    return answer.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  }

  /** Where a kept tail may begin: never between an assistant's tool call and
   *  the results answering it, which every API rejects as an orphaned result. */
  tailStart(keep) {
    let start = Math.max(0, this.messages.length - keep);
    while (start > 0 && this.messages[start]?.role === 'tool') start -= 1;
    while (start < this.messages.length && this.messages[start]?.role === 'tool') start += 1;
    return start;
  }

  compactRule() {
    const ceiling = compactCeiling(this.ctx.window, this.cfg.compactAt);
    return ceiling ? `compacts at ${formatTokens(ceiling)} tokens (${Math.round((ceiling / this.ctx.window) * 100)}%)`
      : 'compacts when the server says the prompt is too long';
  }

  cmdCompactInfo() {
    this.refreshWindow();
    const p = this.palette;
    const used = this.contextUsed();
    const { window } = this.ctx;
    const from = { config: 'from config.json', server: 'stated by the server', table: 'from the model table' };
    const lines = [paint('fg', window ? `context: ${formatTokens(used)} / ${formatTokens(window)} tokens (${Math.round((used / window) * 100)}%)`
      : `context: ${formatTokens(used)} tokens`, p, { bold: true })];
    lines.push(paint('dim', `  ${window ? `window ${formatTokens(window)} ${from[this.ctx.source] || this.ctx.source}`
      : 'window unknown: the server does not state it ("contextWindow" in the config sets it)'} · ${this.messages.length} messages`, p));
    lines.push(paint('dim', `  ${this.compactRule()} · auto-compact ${this.cfg.autoCompact ? 'on' : 'off'} (/compact on|off)`, p));
    if (this.ctx.reported) {
      lines.push(paint('dim', `  last prompt the server counted: ${formatTokens(this.ctx.reported)} tokens`, p));
    }
    const { prompt, cached } = this.usage;
    if (prompt) {
      lines.push(paint('dim', cached ? `  ${Math.round((cached / prompt) * 100)}% of all prompt tokens this session came from the server's cache`
        : '  the server has not reported any cached prompt tokens', p));
    }
    this.renderer.append(lines);
    this.updateStatus();
  }

  async cmdCompact(args) {
    const a = (args || '').trim();
    const word = a.toLowerCase();
    if (word === 'on' || word === 'off') {
      this.cfg.setAutoCompact(word === 'on');
      this.renderer.appendText(paint('dim', `  auto-compact ${word}${word === 'on' ? ` — ${this.compactRule()}` : ''}`, this.palette));
      this.updateStatus();
      return;
    }
    if (word === 'status' || word === 'info') { this.cmdCompactInfo(); return; }
    await this.compact({ focus: a });
  }
};

export { WINDOWS_FILE };
