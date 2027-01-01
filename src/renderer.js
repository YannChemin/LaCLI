// ---------------------------------------------------------------------------
// Renderer: append-only transcript with a live prompt line at the bottom.
// Zen philosophy: no banner, no logo, no permanent chrome. The screen holds
// only conversation; the prompt is a single quiet line. Theme changes repaint
// everything in place, so flipping GNOME dark/light is seamless.
// ---------------------------------------------------------------------------

import {
  themeFor, paletteFromGnome, paint, fg, bg, mix, RESET, BOLD, DIM, ITALIC,
} from './theme.js';

const SGR_RE = /\x1b\[[0-9;]*m/y;
const CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/y;
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/y;
const ESC_RE = /\x1b[()][0-9A-Za-z]|\x1b[=>]/y;
const ANSI_LEN = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>]/g;
const RESET_SGR = '\x1b[0m';
const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;

/** Make a line safe to place at an absolute row: keep our SGR styles, expand
 *  tabs to fixed 8-column stops, drop CR / control chars and any embedded
 *  escape sequences that could move the cursor or scroll the terminal. */
export function sanitizeLine(line, { keepSgr = true } = {}) {
  let out = '';
  let w = 0;
  let i = 0;
  while (i < line.length) {
    let m = null;
    let sgr = false;
    for (const re of [SGR_RE, CSI_RE, OSC_RE, ESC_RE]) {
      re.lastIndex = i;
      m = re.exec(line);
      if (m) { sgr = re === SGR_RE; break; }
    }
    if (m) {
      if (keepSgr && sgr) out += m[0];
      i += m[0].length;
      continue;
    }
    const ch = line[i];
    if (ch === '\x1b' || ch === '\r') { i++; continue; }
    if (ch === '\t') {
      const spaces = 8 - (w % 8);
      out += ' '.repeat(spaces);
      w += spaces;
      i++;
      continue;
    }
    if (CTRL_RE.test(ch)) { i++; continue; }
    const cp = line.codePointAt(i);
    const s = String.fromCodePoint(cp);
    out += s;
    w += codeWidth(cp);
    i += s.length;
  }
  return out;
}

function codeWidth(code) {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f9ff)
  ) ? 2 : 1;
}

export function visibleWidth(s) {
  // Sanitize first (tabs expand to 8-column stops, CR/controls/foreign
  // escapes vanish), then count East-Asian wide chars as 2.
  const plain = sanitizeLine(s, { keepSgr: false });
  let w = 0;
  for (const ch of plain) w += codeWidth(ch.codePointAt(0));
  return w;
}

/**
 * Character-level split of a styled line into chunks of at most `width`
 * visible columns. ANSI sequences pass through untouched; a chunk that
 * starts mid-run re-opens the SGR state active at the split point (the
 * palette helpers close every run with RESET, so the active state is
 * simply the sequences seen since the last reset).
 */
function hardSplit(line, width) {
  const out = [];
  let cur = '';
  let curW = 0;
  let active = '';
  let i = 0;
  while (i < line.length) {
    let m = null;
    let isSgr = false;
    for (const re of [SGR_RE, CSI_RE, OSC_RE, ESC_RE]) {
      re.lastIndex = i;
      m = re.exec(line);
      if (m) { isSgr = re === SGR_RE; break; }
    }
    if (m) {
      if (isSgr) cur += m[0];
      // Only SGR sequences affect the style carried onto continuation
      // chunks; a reset clears it, anything else stays active.
      if (isSgr) {
        if (m[0] === RESET_SGR) active = '';
        else active += m[0];
      }
      i += m[0].length;
      continue;
    }
    const ch = String.fromCodePoint(line.codePointAt(i));
    const w = codeWidth(ch.codePointAt(0));
    if (curW + w > width) {
      out.push(cur);
      cur = active;
      curW = 0;
    }
    cur += ch;
    curW += w;
    i += ch.length;
  }
  if (cur) out.push(cur);
  return out.length ? out : [''];
}

function wrapAnsi(raw, width) {
  // Sanitize before wrapping: tabs, CR and foreign escape sequences must
  // never reach the terminal, and our width math must match what is written.
  const line = sanitizeLine(raw);
  // Word wrapper that keeps ANSI runs intact (we only emit simple SGR);
  // tokens wider than the line are hard-split so nothing can overflow.
  if (visibleWidth(line) <= width) return [line];
  const out = [];
  let cur = '';
  let curW = 0;
  const words = line.split(/(\s+)/);
  for (const word0 of words) {
    let word = word0;
    if (visibleWidth(word) > width) {
      // Single token wider than the line (URL, minified code, …): flush
      // what we have, then hard-split the token across lines.
      if (cur.trim()) {
        out.push(cur);
        cur = '';
        curW = 0;
      }
      const chunks = hardSplit(word, width);
      for (const chunk of chunks.slice(0, -1)) out.push(chunk);
      word = chunks[chunks.length - 1];
    }
    const w = visibleWidth(word);
    if (curW + w > width && cur.trim()) {
      out.push(cur);
      cur = '';
      curW = 0;
    }
    cur += word;
    curW += w;
  }
  if (cur) out.push(cur);
  return out.length ? out : [''];
}

export class Renderer {
  constructor(term, { palette, onThemeChange, details = false } = {}) {
    this.term = term;
    this.mode = palette?.name === 'light' ? 'light' : 'dark';
    this.p = palette || paletteFromGnome(this.mode);
    this.blocks = [];       // structured transcript: {type:'raw'|'tool', ...}
    this.details = Boolean(details); // show tool output by default?
    this.lines = [];        // flattened visible transcript lines (wrapped)
    this.promptLines = [];  // current prompt render
    this.busy = false;
    this.busyLabel = '';
    this.statusText = '';
    this.completion = null; // {items, index}
    this.scroll = 0;        // lines scrolled up from the bottom (0 = follow)
    this._viewportH = 0;    // transcript viewport height from the last draw
    this._streamBuf = '';
    this.onThemeChange = onThemeChange;
  }

  setTheme(mode) {
    this.mode = mode;
    this.p = paletteFromGnome(mode);
    this.onThemeChange?.(mode);
    this.repaintAll();
  }

  refreshPalette() {
    this.p = paletteFromGnome(this.mode);
    this.repaintAll();
  }

  // --- transcript -----------------------------------------------------------

  /** Append raw (already-styled) lines to the transcript. `follow: false`
   *  keeps the current scroll position (used when a stream commits while
   *  the user reads back-history). */
  append(lines, { follow = true } = {}) {
    const width = Math.max(20, this.term.cols - 1);
    const wrapped = [];
    for (const line of lines) {
      wrapped.push(...wrapAnsi(line, width));
    }
    this.blocks.push({ type: 'raw', lines: wrapped });
    this._rebuild();
    if (follow) this.scroll = 0;
    this.draw();
  }

  appendText(text, follow = true) {
    this.append(text.split('\n'), { follow });
  }

  /** Append a tool call as a collapsible block: `summary` is always shown,
   *  `output` is rolled up to one dim hint unless details are expanded. */
  appendTool(summary, output, { follow = true } = {}) {
    const width = Math.max(20, this.term.cols - 1);
    const s = [];
    for (const line of [summary].flat()) s.push(...wrapAnsi(line, width));
    const o = [];
    for (const line of [output].flat()) o.push(...wrapAnsi(line, width));
    this.blocks.push({ type: 'tool', summary: s, output: o, expanded: this.details });
    this._rebuild();
    if (follow) this.scroll = 0;
    this.draw();
  }

  _rebuild() {
    const p = this.p;
    const lines = [];
    for (const b of this.blocks) {
      if (b.type === 'tool') {
        lines.push(...b.summary);
        if (b.expanded) lines.push(...b.output);
        else lines.push(paint('dim',
          `  └ ${b.output.length} line${b.output.length === 1 ? '' : 's'} rolled up — /details or ctrl+t`, p));
      } else lines.push(...b.lines);
    }
    // Safety cap for very long sessions; scroll clamps in draw() anyway.
    this.lines = lines.length > 50000 ? lines.slice(-40000) : lines;
  }

  /** Roll up or expand all tool details in the current transcript. */
  setDetails(on) {
    this.details = Boolean(on);
    for (const b of this.blocks) if (b.type === 'tool') b.expanded = this.details;
    this._rebuild();
    this.draw();
  }

  toggleDetails() {
    this.setDetails(!this.details);
    return this.details;
  }

  /** Expand or roll up only the most recent tool block. */
  toggleLastTool() {
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      if (this.blocks[i].type === 'tool') {
        this.blocks[i].expanded = !this.blocks[i].expanded;
        this._rebuild();
        this.draw();
        return true;
      }
    }
    return false;
  }

  /** Scroll the transcript. Positive delta = up (back into history),
   *  negative = down (toward the newest line). Clamped to [0, maxScroll]. */
  scrollBy(delta) {
    const max = Math.max(0, this.lines.length - this._viewportH);
    const next = Math.min(max, Math.max(0, (this.scroll | 0) + delta));
    if (next !== (this.scroll | 0)) {
      this.scroll = next;
      this.draw();
    }
  }

  /** Scroll one viewport page (dir +1 = up into history, -1 = down). */
  scrollPage(dir) {
    this.scrollBy(dir * Math.max(1, Math.floor(this._viewportH * 0.9)));
  }

  jumpToBottom() {
    if (this.scroll !== 0) { this.scroll = 0; this.draw(); }
  }

  /** Streaming assistant text: the live tail is rendered as its own block
   *  in draw() and committed to the transcript exactly once by endStream().
   *  Keeping it out of this.lines avoids both failure modes of the old
   *  tail-in-transcript approach: stale snapshot rows (the incremental
   *  _drawn pointer skipped shortened tails) and a duplicated final copy. */
  beginStream() {
    this._streamBuf = '';
    this.scroll = 0;
  }

  streamChunk(chunk) {
    this._streamBuf += chunk;
    this.draw();
  }

  endStream() {
    // Commit to the transcript without yanking the view: if the user
    // scrolled back while the response streamed, they keep reading.
    if (this._streamBuf) {
      const rendered = renderMarkdown(this._streamBuf, this.p);
      this.append(rendered, { follow: false });
    }
    this._streamBuf = '';
  }

  clearTranscript() {
    this.blocks = [];
    this.lines = [];
    this.scroll = 0;
    this.term.clearScreen();
    this.draw();
  }

  // --- prompt ---------------------------------------------------------------

  setPrompt(value, cursor, { placeholder = '' } = {}) {
    this._promptValue = value;
    this._promptCursor = cursor;
    this._promptPlaceholder = placeholder;
    this.draw();
  }

  setCompletion(completion) {
    this.completion = completion;
    this.draw();
  }

  setBusy(busy, label = '') {
    this.busy = busy;
    this.busyLabel = label;
    this.draw();
  }

  setStatus(text) {
    this.statusText = text;
    this.draw();
  }

  // --- drawing --------------------------------------------------------------

  repaintAll() {
    this.term.clearScreen();
    this.draw();
  }

  draw() {
    const t = this.term;
    const p = this.p;
    const width = Math.max(20, t.cols - 1);

    const promptBlock = this._renderPrompt(width);
    const completionBlock = this.completion ? this._renderCompletion(width) : [];
    const statusBlock = this.statusText ? [this._renderStatus(width)] : [];
    let streamBlock = [];
    if (this._streamBuf) {
      // Render the live buffer as markdown (goose-style: re-render the safe
      // whole buffer; cheap at terminal sizes). endStream() commits the same
      // rendered form so there's no visual jump at completion.
      const rendered = renderMarkdown(this._streamBuf, this.p);
      for (const line of rendered) {
        for (const w of wrapAnsi(line, width)) streamBlock.push(w);
      }
      // A response taller than the screen keeps only its last rows.
      const base = (this.busy ? 1 : 0) + completionBlock.length
        + promptBlock.length + statusBlock.length;
      const maxStream = Math.max(1, t.rows - base);
      if (streamBlock.length > maxStream) streamBlock = streamBlock.slice(streamBlock.length - maxStream);
    }

    // Bottom-pinned stack: stream tail, busy line, completion popup,
    // a thin separator, the prompt, status — the prompt sits just above
    // the status line at the very bottom (Vibe / Claude Code style). The
    // transcript viewport fills everything above it and scrolls.
    const sep = paint('dim', '─'.repeat(width), p);
    const reserved = streamBlock.length + (this.busy ? 1 : 0)
      + completionBlock.length + 1 + promptBlock.length + statusBlock.length;
    const stackTop = Math.max(1, t.rows - reserved + 1);
    const viewportH = Math.max(0, stackTop - 1);
    this._viewportH = viewportH;

    // Clamp the scroll offset (0 = following the latest line).
    const maxScroll = Math.max(0, this.lines.length - viewportH);
    this.scroll = Math.min(Math.max(0, this.scroll | 0), maxScroll);

    // Visible window: the newest lines ending `scroll` above the bottom,
    // plus a dim marker when history is hidden above.
    let visible = [];
    if (viewportH > 0) {
      let take = viewportH;
      if (this.scroll > 0) {
        visible.push(paint('dim',
          `  ↑ ${this.scroll} line${this.scroll === 1 ? '' : 's'} above — wheel or pgup/pgdn to scroll`, p));
        take -= 1;
      }
      const end = this.lines.length - this.scroll;
      visible = visible.concat(this.lines.slice(Math.max(0, end - take), end));
    }

    // Full-viewport repaint: every row is cleared then written, so shrink,
    // scroll and stream changes can never leave stale rows behind (the old
    // incremental _drawn approach did, once per class of layout change).
    for (let i = 0; i < viewportH; i++) {
      t.moveTo(1 + i, 1);
      t.clearLine();
      if (visible[i]) t.write(hardSplit(visible[i], width)[0]);
    }

    // Bottom stack. Every line is clamped to `width` (= cols - 1) so the
    // terminal can never auto-wrap a drawn row and scroll the prompt away.
    let row = stackTop;
    const place = (line) => {
      if (row > t.rows) return;
      t.moveTo(row, 1);
      t.clearLine();
      t.write(hardSplit(sanitizeLine(line), width)[0]);
      row += 1;
    };

    for (const line of streamBlock) place(line);
    if (this.busy) {
      place(this._renderBusy(width));
    }
    for (const line of completionBlock) place(line);
    // Separator delineates transcript/output (above) from input (below).
    place(sep);
    // Remember where the prompt block actually lands for the caret.
    const promptStart = row;
    for (const line of promptBlock) place(line);
    for (const line of statusBlock) place(line);

    // Clear any leftover lines below.
    while (row <= t.rows) {
      t.moveTo(row, 1);
      t.clearLine();
      row += 1;
    }

    // Cursor: on the prompt's editable position — the prompt block may wrap
    // over several rows, so add the wrapped row the caret belongs to.
    if (!this.busy && promptBlock.length) {
      const cursorCol = this._promptCursorCol ?? 1;
      const cursorRow = promptStart + (this._promptCursorRow ?? 0);
      t.moveTo(Math.max(1, Math.min(t.rows, cursorRow)), Math.max(1, Math.min(width, cursorCol)));
      t.showCursor();
    } else {
      t.hideCursor();
    }
  }

  _renderPrompt(width) {
    const p = this.p;
    const value = this._promptValue ?? '';
    const cursor = this._promptCursor ?? value.length;
    const placeholder = this._promptPlaceholder ?? '';
    const promptChar = this.busy ? ' ' : paint('accent', '❯', p, { bold: true });
    const prefixFirst = `${promptChar} `;
    const prefixCont = '  ';

    // Multiline (Shift+Enter / Ctrl+J / paste): split into logical lines,
    // prefix the first with the prompt glyph and continuations with spaces.
    const logical = value.split('\n');
    const cursorLine = (value.slice(0, cursor).match(/\n/g) || []).length;
    const cursorColInLine = cursor - (value.lastIndexOf('\n', cursor - 1) + 1);

    const out = [];
    this._promptCursorRow = 0;
    this._promptCursorCol = visibleWidth(prefixFirst) + 1;

    for (let i = 0; i < logical.length; i++) {
      const prefix = i === 0 ? prefixFirst : prefixCont;
      const lineText = logical[i];
      const isCursorLine = i === cursorLine;

      let rendered;
      if (!value && placeholder && i === 0 && logical.length === 1) {
        rendered = `${prefix}${paint('dim', placeholder, p, { italic: true })}`;
      } else if (isCursorLine) {
        const before = lineText.slice(0, cursorColInLine);
        const at = lineText.slice(cursorColInLine);
        rendered = `${prefix}${before}${at ? fg(p.cursor) + at + RESET : ''}`;
      } else {
        rendered = `${prefix}${lineText}`;
      }

      const wrapped = hardSplit(sanitizeLine(rendered), width);
      if (isCursorLine) {
        const rowsBefore = out.length;
        const col = visibleWidth(prefix) + visibleWidth(lineText.slice(0, cursorColInLine));
        let off = col;
        let rowIdx = 0;
        while (rowIdx < wrapped.length - 1 && off >= visibleWidth(wrapped[rowIdx])) {
          off -= visibleWidth(wrapped[rowIdx]);
          rowIdx += 1;
        }
        this._promptCursorRow = rowsBefore + rowIdx;
        this._promptCursorCol = off + 1;
      }
      out.push(...wrapped);
    }

    return out.length ? out : [prefixFirst];
  }

  _renderCompletion(width) {
    const p = this.p;
    const { items, index } = this.completion;
    const out = [];
    const maxShow = Math.min(items.length, 8);
    for (let i = 0; i < maxShow; i++) {
      const item = items[(index + i) % items.length];
      const selected = i === 0;
      const label = paint(selected ? 'accent' : 'fg', item.label.padEnd(18), p, selected ? { bold: true } : {});
      const desc = item.description ? paint('dim', item.description, p) : '';
      out.push(`  ${label} ${desc}`);
    }
    if (items.length > maxShow) {
      out.push(paint('dim', `  … ${items.length - maxShow} more`, p));
    }
    return out;
  }

  _renderBusy(width) {
    const p = this.p;
    const label = this.busyLabel || 'thinking';
    return paint('dim', `  ◐ ${label}  (esc to interrupt)`, p, { italic: true });
  }

  _renderStatus(width) {
    const p = this.p;
    return paint('dim', `  ${this.statusText}`, p);
  }
}

// ---------------------------------------------------------------------------
// Markdown-ish rendering for assistant output, themed.
// ---------------------------------------------------------------------------

export function renderMarkdown(text, palette) {
  const p = palette;
  const out = [];
  const lines = text.split('\n');
  let inCode = false;
  let codeLang = '';
  let codeBuf = [];

  const flushCode = () => {
    if (!codeBuf.length && !inCode) return;
    const header = codeLang ? paint('dim', `┌ ${codeLang}`, p) : paint('dim', '┌', p);
    out.push(header);
    for (const cl of codeBuf) {
      out.push(`${paint('dim', '│', p)} ${highlightCode(cl, p, codeLang)}`);
    }
    out.push(paint('dim', '└', p));
    codeBuf = [];
    codeLang = '';
    inCode = false;
  };

  for (const raw of lines) {
    const fence = raw.match(/^\s*```(\w*)/);
    if (fence) {
      if (inCode) flushCode();
      else { inCode = true; codeLang = fence[1] || ''; }
      continue;
    }
    if (inCode) { codeBuf.push(raw); continue; }

    let line = raw;
    // Headings
    const h = line.match(/^(#{1,4})\s+(.*)/);
    if (h) {
      out.push(inlineMd(h[2], p, fg(p.accent) + BOLD));
      continue;
    }
    // Lists
    const li = line.match(/^(\s*)([-*+]|\d+\.)\s+(.*)/);
    if (li) {
      const indent = li[1].replace(/\t/g, '  ');
      out.push(`${indent}${paint('accent2', li[2], p)} ${inlineMd(li[3], p)}`);
      continue;
    }
    // Blockquote
    const bq = line.match(/^>\s?(.*)/);
    if (bq) {
      out.push(`${paint('dim', '▎ ', p)}${inlineMd(bq[1], p, fg(p.dim) + ITALIC)}`);
      continue;
    }
    // Horizontal rule
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      out.push(paint('dim', '─'.repeat(Math.min(40, visibleWidth(line) || 20)), p));
      continue;
    }
    out.push(inlineMd(line, p));
  }
  if (inCode) flushCode();
  return out;
}

/** One piece of inline Markdown: code, bold italic, bold, italic, link. A `**`
 *  after a slash is a glob, and a `*` inside a word is a product. */
const INLINE = new RegExp([
  /(?<ticks>`+)(?<code>.+?)(?<!`)\k<ticks>(?!`)/,
  /(?<![*/])\*\*\*(?=[^\s*])(?<both>(?:`[^`]*`|[^`])+?)(?<![\s/])\*\*\*/,
  /(?<![*/])\*\*(?=[^\s*])(?<bold>(?:`[^`]*`|[^`])+?)(?<![\s/])\*\*/,
  /(?<![\w*/])\*(?=[^\s*])(?<italic>(?:`[^`]*`|[^*`])+)(?<!\s)\*(?![\w*])/,
  /\[(?<label>[^\]]+)\]\((?<url>(?:[^()\s]|\([^()\s]*\))+)\)/,
].map((r) => r.source).join('|'), 'g');

/** Style inline Markdown. The source is split once and every piece is styled
 *  once: a second pass would read the colour codes of the first as text. `base`
 *  is the style around it, which has to come back after each piece. */
function inlineMd(text, p, base = '') {
  const plain = (t) => (t && base ? base + t + RESET : t);
  let out = '';
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    const g = m.groups;
    out += plain(text.slice(at, m.index));
    at = m.index + m[0].length;
    if (g.code !== undefined) out += base + fg(p.accent2) + g.code + RESET;
    else if (g.both !== undefined) out += inlineMd(g.both, p, base + BOLD + ITALIC);
    else if (g.bold !== undefined) out += inlineMd(g.bold, p, base + BOLD);
    else if (g.italic !== undefined) out += inlineMd(g.italic, p, base + ITALIC);
    else out += inlineMd(g.label, p, base + fg(p.accent)) + paint('dim', ` (${g.url})`, p);
  }
  return out + plain(text.slice(at));
}

const KEYWORDS = 'const|let|var|function|return|if|else|for|while|import|export|from|class|def|print|async|await|try|catch|finally|throw|new|this|self|None|True|False|null|true|false|undefined|in|of|not|and|or|elif|lambda|yield|with|as|pass|raise|except|interface|type|enum|struct|pub|fn|mut|impl|match|case|default|switch|do|goto|break|continue|require|module|package';

// Which mark starts a comment. Without a known language, both do.
const HASH_LANGS = /^(ba|z|fi)?sh$|^(shell|console|py|python\d?|rb|ruby|r|perl|pl|ya?ml|toml|ini|conf|make|makefile|cmake|dockerfile)$/i;
const SLASH_LANGS = /^([cm]?[jt]sx?|javascript|typescript|c|h|cc|cpp|cxx|hpp|cs|java|kotlin|go|rust|rs|swift|php|scala|json[c5]?|opencl|cl)$/i;

const codeTokens = (marks) => new RegExp([
  `(?<comment>(?<=^|\\s)(?:${marks}).*$)`,
  /(?<string>"(?:\\.|[^"\\])*"|(?<!\w)'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/.source,
  `(?<keyword>\\b(?:${KEYWORDS})\\b)`,
  /(?<number>\b\d+(?:\.\d+)?\b)/.source,
].join('|'), 'g');
const HASH_TOKENS = codeTokens('#');
const SLASH_TOKENS = codeTokens('//');
const ANY_TOKENS = codeTokens('#|//');

/** Colour one line of code. Only colours are added: the text stays what it was. */
function highlightCode(line, p, lang = '') {
  const tokens = HASH_LANGS.test(lang) ? HASH_TOKENS : SLASH_LANGS.test(lang) ? SLASH_TOKENS : ANY_TOKENS;
  return line.replace(tokens, (m, ...rest) => {
    const g = rest.at(-1);
    const style = g.comment ? fg(p.dim) + ITALIC : g.string ? fg(p.accent2) : g.keyword ? fg(p.accent) + BOLD : fg(p.warn);
    return style + m + RESET;
  });
}
