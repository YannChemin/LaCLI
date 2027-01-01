// ---------------------------------------------------------------------------
// Terminal engine: raw-mode stdin, key decoding, line editing, history,
// slash-command completion. No dependencies.
// ---------------------------------------------------------------------------

const ESC = '\x1b';

export class Terminal {
  constructor({ onResize } = {}) {
    this.stdout = process.stdout;
    this.stdin = process.stdin;
    this.raw = false;
    this.altScreen = false;
    this._onResize = onResize;
    this._resizeHandler = () => this._onResize?.(this.cols, this.rows);
  }

  get cols() { return this.stdout.columns || 80; }
  get rows() { return this.stdout.rows || 24; }

  enter() {
    this.raw = true;
    this.stdin.setRawMode(true);
    this.stdin.resume();
    this.stdin.setEncoding('utf8');
    this._keyHandler = (data) => this._dispatch(data);
    this.stdin.on('data', this._keyHandler);
    process.on('SIGWINCH', this._resizeHandler);
    // Mouse capture OFF by default so native terminal text selection
    // (highlight -> Ctrl+Shift+C clipboard in GNOME Terminal) works.
    // Enable with /mouse on or Ctrl+P for mouse-wheel scrolling.
    this.mouse = false;
    this.setMouse(false);
  }

  /** Ask for attention: the terminal decides whether that is a sound. */
  bell() { this.stdout.write('\x07'); }

  setMouse(on) {
    this.mouse = Boolean(on);
    // SGR mouse reporting: enables wheel scrolling. When off, native terminal
    // text selection (highlight -> clipboard) works normally in GNOME Terminal.
    this.write(this.mouse ? `${ESC}[?1006h${ESC}[?1000h` : `${ESC}[?1006l${ESC}[?1000l`);
  }

  exit() {
    if (!this.raw) return;
    this.raw = false;
    try { this.stdin.off('data', this._keyHandler); } catch { /* ignore */ }
    try { this.stdin.setRawMode(false); } catch { /* ignore */ }
    this.stdin.pause();
    process.off('SIGWINCH', this._resizeHandler);
    try { this.write(`${ESC}[?1006l${ESC}[?1000l`); } catch { /* ignore */ }
  }

  write(s) { this.stdout.write(s); }

  hideCursor() { this.write(`${ESC}[?25l`); }
  showCursor() { this.write(`${ESC}[?25h`); }

  clearScreen() { this.write(`${ESC}[2J${ESC}[3J`); }
  moveTo(row, col) { this.write(`${ESC}[${row};${col}H`); }
  clearLine() { this.write(`${ESC}[2K`); }

  // Key dispatch -------------------------------------------------------------

  _dispatch(data) {
    // Pasted blocks arrive as one chunk containing newlines. Treating each
    // newline as Enter would submit many times (aider/goose paste safety),
    // so a paste inserts newlines; a lone Enter/CRLF still submits.
    // Heuristic: paste = no escapes, has a line break, and either has >1
    // line break or has text after a line break (so "ab\r" = typed+Enter,
    // but "a\nb" / "a\nb\n" = paste).
    const hasNewline = data.includes('\n') || data.includes('\r');
    const hasEsc = data.includes(ESC);
    const breaks = (data.match(/\r\n|\r|\n/g) || []).length;
    const isPaste = !hasEsc && hasNewline && (breaks > 1 || /(\r\n|\r|\n)./.test(data));

    let i = 0;
    while (i < data.length) {
      const ch = data[i];

      // Escape sequences, consumed as a unit.
      if (ch === ESC) {
        const consumed = this._dispatchEscape(data, i);
        i += consumed;
        continue;
      }

      // Newlines.
      if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && data[i + 1] === '\n') i += 1; // swallow CRLF as one
        // Ctrl+J is a bare LF (0x0a) — use it as literal newline (goose).
        // CR / CRLF is Enter (submit), unless this is a paste chunk.
        const isCtrlJ = ch === '\n';
        this._emit({ key: (isPaste || isCtrlJ) ? 'newline' : 'enter' });
        i += 1;
        continue;
      }

      // Control characters.
      const ctrl = this._controlKey(ch);
      if (ctrl) { this._emit({ key: ctrl }); i += 1; continue; }

      // Printable run: accumulate consecutive printable codepoints.
      let j = i + 1;
      while (j < data.length && data[j] >= ' ' && data[j] !== '\x7f') j += 1;
      const run = data.slice(i, j);
      this._emit(run.length === 1 ? { key: 'char', char: run } : { key: 'chars', text: run });
      i = j;
    }
  }

  _controlKey(ch) {
    switch (ch) {
      case '\r': case '\n': return 'enter'; // handled in _dispatch
      case '\t': return 'tab';
      case '\x7f': case '\b': return 'backspace';
      case '\x03': return 'ctrl-c';
      case '\x04': return 'ctrl-d';
      case '\x1a': return 'ctrl-z';
      case '\x0c': return 'ctrl-l';
      case '\x15': return 'ctrl-u';
      case '\x0b': return 'ctrl-k';
      case '\x10': return 'ctrl-p';
      case '\x14': return 'ctrl-t';
      case '\x19': return 'ctrl-y';
      // Ctrl+A is a global shortcut (accept everything), not readline-home.
      case '\x01': return 'ctrl-a';
      case '\x05': return 'end';
      case '\x02': return 'word-left';
      case '\x06': return 'word-right';
      case '\x0a': return 'newline'; // Ctrl+J (goose/aider-style literal newline)
      default: return null;
    }
  }

  // Decode an escape sequence starting at index i in data.
  // Returns the number of code units consumed.
  _dispatchEscape(data, i) {
    if (i + 1 >= data.length) { this._emit({ key: 'escape' }); return 1; }
    const next = data[i + 1];
    if (next === '[') {
      // CSI: scan for the final byte in the 0x40-0x7e range.
      let k = i + 2;
      while (k < data.length && !(data[k] >= '@' && data[k] <= '~')) k += 1;
      // The sequence includes the final byte: the key map below uses final
      // bytes as keys ('A', '3~', …) and the modifier check expects forms
      // like '1;5C'. Slicing up to k would drop them and swallow every
      // arrow / Home / End / Delete press.
      const end = Math.min(k + 1, data.length);
      const seq = data.slice(i + 2, end);
      const consumed = end - i;
      if (seq.startsWith('<')) {
        // SGR mouse report: <button;x;y M (press) / m (release).
        // Wheel: button 64 = up, 65 = down. Releases are ignored so one
        // wheel notch scrolls exactly once. Other buttons: not used.
        if (seq.endsWith('M')) {
          const btn = parseInt(seq.slice(1), 10);
          if (btn === 64) this._emit({ key: 'wheel-up' });
          else if (btn === 65) this._emit({ key: 'wheel-down' });
        }
        return consumed;
      }
      const map = {
        A: 'up', B: 'down', C: 'right', D: 'left',
        H: 'home', F: 'end',
        Z: 'shift-tab',
        '1~': 'home', '2~': 'insert', '3~': 'delete',
        '4~': 'end', '5~': 'pageup', '6~': 'pagedown',
        '7~': 'home', '8~': 'end',
        // Modifier variants.
        '1;2A': 'shift-up', '1;2B': 'shift-down',
        '5;2~': 'pageup', '6;2~': 'pagedown',
        // Newline (Shift/Ctrl+Alt variants reported by some terminals).
        '13;2u': 'newline', '27;2;13~': 'newline',
      };
      if (map[seq]) this._emit({ key: map[seq] });
      else if (seq === '1;5C' || seq === '1;5D') this._emit({ key: seq.endsWith('C') ? 'word-right' : 'word-left' });
      else if (seq.endsWith('~')) {
        const num = parseInt(seq, 10);
        if (num === 3) this._emit({ key: 'delete' });
      }
      // Unknown sequences are swallowed.
      return consumed;
    }
    if (next === 'O') {
      // SS3: function keys, plus application-cursor-mode Home/End.
      const map = { P: 'f1', Q: 'f2', R: 'f3', S: 'f4', H: 'home', F: 'end' };
      if (map[data[i + 2]]) this._emit({ key: map[data[i + 2]] });
      return 3;
    }
    // Alt+Enter (ESC followed by CR/LF) = newline (multiline input).
    if (next === '\r' || next === '\n') { this._emit({ key: 'newline' }); return 2; }
    // Alt+char (ESC + printable): treat as the plain character.
    this._emit({ key: 'char', char: next });
    return 2;
  }

  _emit(event) { this._listener?.(event); }
  onKey(listener) { this._listener = listener; }
}

// ---------------------------------------------------------------------------
// Line editor: buffer + cursor, history, slash completion.
// ---------------------------------------------------------------------------

export class LineEditor {
  constructor({ history = [], onComplete } = {}) {
    this.value = '';
    this.cursor = 0;
    this.history = [...history];
    this.histIndex = this.history.length;
    this.draft = '';
    this.onComplete = onComplete; // (prefix) => [{label, insert, description}]
    this.completion = null;       // {items, index}
  }

  reset() {
    this.value = '';
    this.cursor = 0;
    this.completion = null;
  }

  insert(text) {
    this.value = this.value.slice(0, this.cursor) + text + this.value.slice(this.cursor);
    this.cursor += text.length;
    this._closeCompletion();
  }

  backspace() {
    if (this.cursor === 0) return false;
    this.value = this.value.slice(0, this.cursor - 1) + this.value.slice(this.cursor);
    this.cursor -= 1;
    this._closeCompletion();
    return true;
  }

  delete() {
    if (this.cursor >= this.value.length) return false;
    this.value = this.value.slice(0, this.cursor) + this.value.slice(this.cursor + 1);
    this._closeCompletion();
    return true;
  }

  moveLeft() { if (this.cursor > 0) this.cursor -= 1; }
  moveRight() { if (this.cursor < this.value.length) this.cursor += 1; }

  moveWordLeft() {
    let i = this.cursor;
    while (i > 0 && /\s/.test(this.value[i - 1])) i -= 1;
    while (i > 0 && !/\s/.test(this.value[i - 1])) i -= 1;
    this.cursor = i;
  }

  moveWordRight() {
    let i = this.cursor;
    const n = this.value.length;
    while (i < n && /\s/.test(this.value[i])) i += 1;
    while (i < n && !/\s/.test(this.value[i])) i += 1;
    this.cursor = i;
  }

  home() { this.cursor = 0; }
  end() { this.cursor = this.value.length; }

  killLine() { this.value = this.value.slice(0, this.cursor); this._closeCompletion(); }
  killToStart() { this.value = this.value.slice(this.cursor); this.cursor = 0; this._closeCompletion(); }

  /** Insert a newline at the cursor (used by Shift/Alt+Enter multiline). */
  newline() {
    this.insert('\n');
  }

  submit() {
    const text = this.value;
    if (text.trim()) {
      this.history.push(text);
      if (this.history.length > 500) this.history.shift();
    }
    this.histIndex = this.history.length;
    this.reset();
    return text;
  }

  historyUp() {
    if (this.histIndex === this.history.length) this.draft = this.value;
    if (this.histIndex === 0) return false;
    this.histIndex -= 1;
    this.value = this.history[this.histIndex];
    this.cursor = this.value.length;
    return true;
  }

  historyDown() {
    if (this.histIndex >= this.history.length) return false;
    this.histIndex += 1;
    this.value = this.histIndex === this.history.length ? this.draft : this.history[this.histIndex];
    this.cursor = this.value.length;
    return true;
  }

  _closeCompletion() { this.completion = null; }

  /** Compute completions for the current input (slash commands or paths). */
  requestCompletion() {
    if (!this.onComplete) return;
    const items = this.onComplete(this.value, this.cursor) || [];
    if (items.length === 0) { this.completion = null; return; }
    // If only one item and it fully matches, keep menu open for confirmation.
    this.completion = { items, index: 0 };
  }

  completeNext() {
    if (!this.completion) return;
    this.completion.index = (this.completion.index + 1) % this.completion.items.length;
  }

  completePrev() {
    if (!this.completion) return;
    const n = this.completion.items.length;
    this.completion.index = (this.completion.index - 1 + n) % n;
  }

  acceptCompletion() {
    if (!this.completion) return false;
    const item = this.completion.items[this.completion.index];
    if (!item) return false;
    if (item.insert !== undefined) {
      // Word-aware replacement: complements may target just the token under
      // the cursor (matchStart..matchEnd); slash completion replaces the line.
      const start = item.matchStart ?? 0;
      const end = item.matchEnd ?? this.value.length;
      this.value = this.value.slice(0, start) + item.insert + this.value.slice(end);
      this.cursor = start + item.insert.length;
    }
    this.completion = null;
    return true;
  }
}