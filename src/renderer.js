// ---------------------------------------------------------------------------
// Renderer: append-only transcript with a live prompt line at the bottom.
// Zen philosophy: no banner, no logo, no permanent chrome. The screen holds
// only conversation; the prompt is a single quiet line. Theme changes repaint
// everything in place, so flipping GNOME dark/light is seamless.
// ---------------------------------------------------------------------------

import {
  themeFor, paint, fg, bg, mix, RESET, BOLD, DIM, ITALIC,
} from './theme.js';

const ANSI_LEN = /\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07|\x1b[=>]/g;
const SGR_RE = /\x1b\[[0-9;]*m/y;
const OSC_RE = /\x1b\][^\x07]*\x07/y;
const ESC_RE = /\x1b[=>]/y;
const RESET_SGR = '\x1b[0m';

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
  // Strip ANSI, then count East-Asian wide chars as 2.
  const plain = s.replace(ANSI_LEN, '');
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
    for (const re of [SGR_RE, OSC_RE, ESC_RE]) {
      re.lastIndex = i;
      m = re.exec(line);
      if (m) { isSgr = re === SGR_RE; break; }
    }
    if (m) {
      cur += m[0];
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

function wrapAnsi(line, width) {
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
  constructor(term, { palette, onThemeChange } = {}) {
    this.term = term;
    this.mode = palette?.name === 'light' ? 'light' : 'dark';
    this.p = themeFor(this.mode);
    this.lines = [];        // rendered transcript lines (already wrapped)
    this.promptLines = [];  // current prompt render
    this.busy = false;
    this.busyLabel = '';
    this.statusText = '';
    this.completion = null; // {items, index}
    this._drawn = 0;
    this.onThemeChange = onThemeChange;
  }

  setTheme(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.p = themeFor(mode);
    this.onThemeChange?.(mode);
    this.repaintAll();
  }

  // --- transcript -----------------------------------------------------------

  /** Append raw (already-styled) lines to the transcript. */
  append(lines) {
    const width = Math.max(20, this.term.cols - 1);
    for (const line of lines) {
      for (const w of wrapAnsi(line, width)) this.lines.push(w);
    }
    this._drawn = Math.min(this._drawn, this.lines.length);
    this.draw();
  }

  appendText(text) {
    this.append(text.split('\n'));
  }

  /** Streaming assistant text: accumulate then re-render the tail. */
  beginStream() {
    this._streamBuf = '';
    this._streamStart = this.lines.length;
  }

  streamChunk(chunk) {
    this._streamBuf += chunk;
    this._renderStreamTail();
  }

  endStream() {
    if (this._streamBuf) {
      this.appendText(this._streamBuf);
    }
    this._streamBuf = '';
    this._streamStart = null;
  }

  _renderStreamTail() {
    const width = Math.max(20, this.term.cols - 1);
    const rendered = [];
    for (const line of this._streamBuf.split('\n')) {
      for (const w of wrapAnsi(line, width)) rendered.push(w);
    }
    // Replace previous tail.
    this.lines.length = Math.min(this.lines.length, this._streamStart ?? this.lines.length);
    this.lines.push(...rendered);
    this.draw();
  }

  clearTranscript() {
    this.lines = [];
    this._drawn = 0;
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
    this._drawn = 0;
    this.draw();
  }

  draw() {
    const t = this.term;
    const p = this.p;
    const width = Math.max(20, t.cols - 1);

    // Transcript region: everything except prompt+completion+status.
    const promptBlock = this._renderPrompt(width);
    const completionBlock = this.completion ? this._renderCompletion(width) : [];
    const statusBlock = this.statusText ? [this._renderStatus(width)] : [];
    const reserved = promptBlock.length + completionBlock.length + statusBlock.length + (this.busy ? 1 : 0);
    const transcriptHeight = Math.max(1, t.rows - reserved);

    // Keep only the last transcriptHeight lines.
    if (this.lines.length > transcriptHeight) {
      this.lines = this.lines.slice(this.lines.length - transcriptHeight);
      this._drawn = 0;
    }

    // Draw transcript lines that changed. Every screen row we write is
    // cleared immediately before being written, so no blanket clear is
    // needed here: erasing line 1 up front would wipe the first transcript
    // line on every repaint, since only lines >= _drawn get rewritten.
    for (let i = this._drawn; i < this.lines.length; i++) {
      t.moveTo(1 + i, 1);
      t.clearLine();
      t.write(this.lines[i]);
    }
    this._drawn = this.lines.length;

    // Position below transcript.
    let row = Math.min(t.rows, this.lines.length + 1);
    const place = (line) => {
      if (row > t.rows) return;
      t.moveTo(row, 1);
      t.clearLine();
      t.write(line);
      row += 1;
    };

    if (this.busy) {
      place(this._renderBusy(width));
    }
    for (const line of completionBlock) place(line);
    // Remember where the prompt block actually lands: `row` keeps advancing
    // through the clear-below loop, so it can no longer be used to locate
    // the prompt afterwards.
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
    const prefix = `${promptChar} `;

    let text;
    let cursorOffset;
    if (!value && placeholder) {
      text = `${prefix}${paint('dim', placeholder, p, { italic: true })}`;
      cursorOffset = visibleWidth(prefix);
    } else {
      const before = value.slice(0, cursor);
      const at = value.slice(cursor);
      text = `${prefix}${before}${at ? fg(p.cursor) + at + RESET : ''}`;
      cursorOffset = visibleWidth(prefix + before);
    }

    // Long input wraps instead of overflowing: a line wider than the
    // terminal would wrap past the last row and desync every absolute
    // cursor placement.
    const lines = hardSplit(text, width);

    // Map the edit point onto the wrapped block.
    let off = cursorOffset;
    let rowIdx = 0;
    while (rowIdx < lines.length - 1 && off >= visibleWidth(lines[rowIdx])) {
      off -= visibleWidth(lines[rowIdx]);
      rowIdx += 1;
    }
    this._promptCursorRow = rowIdx;
    this._promptCursorCol = off + 1;
    return lines;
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
      out.push(`${paint('dim', '│', p)} ${highlightCode(cl, p)}`);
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
      const level = h[1].length;
      const sizes = ['', '', '', ''];
      out.push(paint('accent', inlineMd(h[2], p), p, { bold: true }));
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
      out.push(`${paint('dim', '▎ ', p)}${paint('dim', inlineMd(bq[1], p), p, { italic: true })}`);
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

function inlineMd(text, p) {
  let s = text
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // code spans
  s = s.replace(/`([^`]+)`/g, (_, code) => fg(p.accent2) + code + RESET);
  // bold
  s = s.replace(/\*\*([^*]+)\*\*/g, (_, t) => BOLD + t + RESET);
  // italic
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, (_, pre, t) => pre + ITALIC + t + RESET);
  // links -> text (url)
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) =>
    fg(p.accent) + label + RESET + paint('dim', ` (${url})`, p));
  return s;
}

const KEYWORDS = /\b(const|let|var|function|return|if|else|for|while|import|export|from|class|def|print|async|await|try|catch|finally|throw|new|this|self|None|True|False|null|true|false|undefined|in|of|not|and|or|elif|lambda|yield|with|as|pass|raise|except|interface|type|enum|struct|pub|fn|mut|impl|match|case|default|switch|do|goto|break|continue|require|module|package)\b/g;

function highlightCode(line, p) {
  // Escape then colorize strings, comments, numbers, keywords. Very light.
  let s = line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  s = s.replace(/(&quot;|&#39;)(.*?)\1/g, (m) => fg(p.accent2) + m + RESET);
  s = s.replace(/(\/\/.*$|#.*$)/gm, (m) => fg(p.dim) + ITALIC + m + RESET);
  s = s.replace(KEYWORDS, (m) => fg(p.accent) + BOLD + m + RESET);
  s = s.replace(/\b(\d+(\.\d+)?)\b/g, (m) => fg(p.warn) + m + RESET);
  return s;
}