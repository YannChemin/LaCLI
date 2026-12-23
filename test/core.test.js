import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Terminal, LineEditor } from '../src/terminal.js';
import { Renderer, visibleWidth, renderMarkdown } from '../src/renderer.js';
import { themeFor, mix, paint, PALETTES } from '../src/theme.js';
import { globToRegExp, runTool, TOOL_DEFS } from '../src/tools.js';
import { buildCommands, slashCompleter } from '../src/commands.js';

// --- helpers ----------------------------------------------------------------

/** Mock terminal that replays renderer ops onto a character grid. */
class MockTerm {
  constructor(cols = 80, rows = 24) {
    this.cols = cols;
    this.rows = rows;
    this.grid = Array.from({ length: rows }, () => Array(cols).fill(' '));
    this.row = 0;
    this.col = 0;
    this.cursor = null; // last position the renderer parked the caret at
  }

  write(s) {
    const plain = s.replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07|\x1b[=>]/g, '');
    for (const ch of plain) {
      if (this.col < this.grid[this.row].length) this.grid[this.row][this.col] = ch;
      this.col += 1;
    }
  }

  moveTo(row, col) {
    this.row = row - 1;
    this.col = col - 1;
    this.cursor = [row, col];
  }

  clearLine() { this.grid[this.row].fill(' '); }
  clearScreen() { for (const r of this.grid) r.fill(' '); }
  hideCursor() {}
  showCursor() {}

  line(n) { return this.grid[n - 1].join('').replace(/\s+$/, ''); }
}

test('Terminal: CSI sequences decode to keys (arrows, home/end, delete)', () => {
  const t = new Terminal();
  const events = [];
  t.onKey((ev) => events.push(ev));
  t._dispatch('\x1b[C');    // right
  t._dispatch('\x1b[D');    // left
  t._dispatch('\x1b[A');    // up
  t._dispatch('\x1b[B');    // down
  t._dispatch('\x1b[H');    // home
  t._dispatch('\x1b[F');    // end
  t._dispatch('\x1b[3~');   // delete
  t._dispatch('\x1b[1~');   // home (xterm)
  t._dispatch('\x1b[4~');   // end (xterm)
  t._dispatch('\x1b[1;5C'); // ctrl-right
  t._dispatch('\x1b[Z');    // shift-tab
  t._dispatch('\x1bOH');    // home (application mode)
  assert.deepEqual(events.map((e) => e.key), [
    'right', 'left', 'up', 'down', 'home', 'end',
    'delete', 'home', 'end', 'word-right', 'shift-tab', 'home',
  ]);
});

test('Terminal: mixed printable + control chunks are not dropped', () => {
  const t = new Terminal();
  const events = [];
  t.onKey((ev) => events.push(ev));
  t._dispatch('ab\r');
  t._dispatch('c\x7f');
  assert.deepEqual(events, [
    { key: 'chars', text: 'ab' }, { key: 'enter' },
    { key: 'char', char: 'c' }, { key: 'backspace' },
  ]);
});

test('Terminal: multiline/newline keys and paste are safe', () => {
  const t = new Terminal();
  const events = [];
  t.onKey((ev) => events.push(ev));
  // Ctrl+J = literal newline
  t._dispatch('\n');
  // Alt+Enter (ESC + CR)
  t._dispatch('\x1b\r');
  // Pasted multi-line chunk must NOT submit; it inserts newlines.
  t._dispatch('line1\nline2\n');
  // A single CR is still Enter (submit).
  t._dispatch('\r');
  assert.deepEqual(events.map((e) => e.key || e.text), [
    'newline',
    'newline',
    'chars', 'newline', 'chars', 'newline', // paste: "line1", nl, "line2", nl
    'enter',
  ]);
  // Confirm the paste text was preserved.
  const texts = events.filter((e) => e.key === 'chars').map((e) => e.text);
  assert.deepEqual(texts, ['line1', 'line2']);
});

test('Terminal: scroll keys and mouse wheel decode', () => {
  const t = new Terminal();
  const events = [];
  t.onKey((ev) => events.push(ev));
  t._dispatch('\x1b[<64;12;5M'); // wheel up (press)
  t._dispatch('\x1b[<64;12;5m'); // wheel up (release): ignored
  t._dispatch('\x1b[<65;12;5M'); // wheel down
  t._dispatch('\x1b[1;2A');      // shift-up
  t._dispatch('\x1b[1;2B');      // shift-down
  t._dispatch('\x1b[5;2~');      // shift-PgUp
  t._dispatch('\x1b[6;2~');      // shift-PgDn
  assert.deepEqual(events.map((e) => e.key), [
    'wheel-up', 'wheel-down', 'shift-up', 'shift-down', 'pageup', 'pagedown',
  ]);
});

test('Renderer: caret is pinned to the prompt line, not at the screen bottom', () => {
  const term = new MockTerm(80, 24);
  const r = new Renderer(term, {});
  r.setPrompt('hello world', 11, { placeholder: 'ask' });
  r.setStatus('status here');
  // Bottom-pinned layout: status on the last row, prompt just above it,
  // caret right after the typed text on the prompt row.
  assert.equal(term.line(24).includes('status here'), true);
  assert.equal(term.line(23).includes('hello world'), true);
  assert.deepEqual(term.cursor, [23, visibleWidth('❯ hello world') + 1]);
});

test('Renderer: transcript line 1 survives later repaints', () => {
  const term = new MockTerm(80, 24);
  const r = new Renderer(term, {});
  r.append(['first user line', 'second line']);
  // Repaints that used to erase row 1 with a blanket clearLine at (1,1).
  r.setPrompt('typing', 6, {});
  r.setBusy(true, 'thinking');
  // Transcript stays at the top; busy line + separator + prompt in bottom stack.
  assert.equal(term.line(1), 'first user line');
  assert.equal(term.line(2), 'second line');
  assert.ok(term.line(22).includes('thinking'));
  assert.ok(term.line(23).includes('─')); // separator above prompt
  r.setBusy(false);
  r.setPrompt('', 0, { placeholder: 'ask' });
  assert.equal(term.line(1), 'first user line');
  assert.equal(term.line(2), 'second line');
  // Separator + prompt pinned to the bottom.
  assert.ok(term.line(23).includes('─'));
  assert.ok(term.line(24).includes('ask'));
});

test('Renderer: streaming shows each line exactly once (no stale snapshots, no duplicate commit)', () => {
  const term = new MockTerm(60, 24);
  const r = new Renderer(term, {});
  r.append(['user line']);
  r.setBusy(true, 'thinking');

  const countLine = (needle) =>
    term.grid.filter((row) => row.join('').includes(needle)).length;

  const text = 'Alpha beta gamma.\nDelta epsilon zeta.\nEta theta iota.';
  // Feed in small chunks so intermediate renders are shorter than the final.
  r.beginStream();
  for (let i = 0; i < text.length; i += 5) {
    r.streamChunk(text.slice(i, i + 5));
    // Mid-stream: nothing may appear twice on screen.
    assert.ok(countLine('Alpha beta gamma.') <= 1, `dup after ${i + 5} chars`);
  }
  assert.equal(countLine('Delta epsilon zeta.'), 1);
  assert.equal(countLine('Eta theta iota.'), 1);

  // Commit: the text joins the transcript exactly once, below the user line.
  r.endStream();
  r.setBusy(false);
  assert.equal(countLine('Alpha beta gamma.'), 1);
  assert.equal(countLine('Delta epsilon zeta.'), 1);
  assert.equal(countLine('Eta theta iota.'), 1);
  assert.equal(countLine('user line'), 1);
});

test('Renderer: long prompt wraps and the caret follows the wrapped row', () => {
  const term = new MockTerm(40, 20);
  const r = new Renderer(term, {});
  const long = 'x'.repeat(120);
  r.setPrompt(long, 120, {});
  // Width = 39; '❯ ' + 120 x's = 122 cols => rows of 39/39/39/5.
  // Bottom-pinned: separator on row 16, 4-line prompt on rows 17-20.
  assert.ok(term.line(16).includes('─'));
  assert.ok(term.line(17).includes('❯'));
  assert.ok(term.line(18).includes('x'));
  assert.ok(term.line(19).includes('x'));
  assert.equal(term.line(20), 'xxxxx');
  // Caret sits after the last x on the final wrapped row.
  assert.deepEqual(term.cursor, [20, 6]);
  // Nothing overflows the terminal width.
  for (let i = 0; i < term.rows; i++) {
    assert.ok(visibleWidth(term.grid[i].join('')) <= term.cols);
  }
});

test('Renderer: transcript scrolls back and follows new content', () => {
  const term = new MockTerm(60, 20);
  const r = new Renderer(term, {});
  r.setStatus('st');
  for (let i = 1; i <= 30; i++) r.append([`line-${i}`]);
  // Viewport = rows 1-17 (separator 18, prompt 19, status 20); newest 17 lines visible.
  assert.equal(term.line(1), 'line-14');
  assert.equal(term.line(17), 'line-30');
  assert.ok(term.line(18).includes('─'));
  assert.ok(term.line(19).includes('❯'));

  // Scroll up 5: dim marker on row 1, window ends at line-25.
  r.scrollBy(5);
  assert.ok(term.line(1).includes('↑ 5'));
  assert.equal(term.line(17), 'line-25');

  // Scroll past the bottom clamps back to following.
  r.scrollPage(-1);
  assert.equal(term.line(17), 'line-30');
  assert.equal(r.scroll, 0);

  // New content follows automatically…
  r.append(['fresh']);
  assert.equal(term.line(17), 'fresh');

  // …but scrolling back mid-stream is not yanked by chunks or the commit.
  r.beginStream();
  r.scrollBy(3);
  r.streamChunk('partial answer');
  r.endStream();
  assert.equal(r.scroll, 3);
});

test('LineEditor: insert, cursor, backspace', () => {
  const e = new LineEditor();
  e.insert('hello');
  e.moveLeft(); e.moveLeft();
  e.insert('X');
  assert.equal(e.value, 'helXlo');
  assert.equal(e.cursor, 4);
  e.backspace(); // removes X
  assert.equal(e.value, 'hello');
  assert.equal(e.cursor, 3);
  e.backspace(); // removes l
  assert.equal(e.value, 'helo');
  assert.equal(e.cursor, 2);
});

test('LineEditor: history', () => {
  const e = new LineEditor({ history: ['first'] });
  e.value = 'second'; e.cursor = 6;
  e.submit();
  assert.deepEqual(e.history, ['first', 'second']);
  assert.ok(e.historyUp());
  assert.equal(e.value, 'second');
  assert.ok(e.historyUp());
  assert.equal(e.value, 'first');
  assert.ok(!e.historyUp());
  assert.ok(e.historyDown());
  assert.equal(e.value, 'second');
});

test('LineEditor: kill commands', () => {
  const e = new LineEditor();
  e.insert('abc def');
  e.moveWordLeft(); // cursor at 'def' start -> after space? word-left lands on 'abc' end
  e.killLine();
  assert.ok(['abc ', 'abc'].includes(e.value) || e.value.length <= 4);
  const e2 = new LineEditor();
  e2.insert('hello world');
  e2.home();
  e2.killToStart();
  assert.equal(e2.value, 'hello world');
  e2.end(); e2.moveWordLeft(); e2.killLine();
  assert.equal(e2.value, 'hello ');
});

test('LineEditor: word motion', () => {
  const e = new LineEditor();
  e.insert('foo bar baz');
  e.home();
  e.moveWordRight();
  assert.equal(e.cursor, 3);
  e.moveWordRight();
  assert.equal(e.cursor, 7);
  e.moveWordLeft();
  assert.equal(e.cursor, 4);
});

test('visibleWidth: ANSI stripped, wide chars counted', () => {
  assert.equal(visibleWidth('\x1b[31mhello\x1b[0m'), 5);
  assert.equal(visibleWidth('你好'), 4);
  assert.equal(visibleWidth('❯'), 1);
});

test('theme: palettes exist and mix works', () => {
  assert.ok(PALETTES.dark && PALETTES.light);
  assert.equal(themeFor('light').name, 'light');
  assert.equal(themeFor('nonsense').name, 'dark');
  assert.equal(mix('#000000', '#ffffff', 0.5), '#808080');
  const s = paint('accent', 'x', PALETTES.dark);
  assert.ok(s.includes('x'));
  assert.ok(s.startsWith('\x1b['));
});

test('markdown rendering: fences, headings, lists', () => {
  const p = PALETTES.dark;
  const out = renderMarkdown('# Title\n\n```js\nconst x = 1;\n```\n\n- item one\n- item two\n\n> quote', p);
  const text = out.join('\n');
  assert.ok(text.includes('Title'));
  assert.ok(text.includes('const'));
  assert.ok(text.includes('item one'));
  assert.ok(text.includes('quote'));
  assert.ok(out.some((l) => l.includes('┌')));
});

test('glob matcher basics', () => {
  assert.ok(globToRegExp('*.js').test('app.js'));
  assert.ok(!globToRegExp('*.js').test('src/app.js'));
  assert.ok(globToRegExp('**/*.js').test('src/app.js'));
  assert.ok(globToRegExp('src/*.js').test('src/app.js'));
  assert.ok(!globToRegExp('src/*.js').test('src/deep/app.js'));
  assert.ok(globToRegExp('?.js').test('a.js'));
  assert.ok(!globToRegExp('?.js').test('ab.js'));
});

test('commands: registry and completion', () => {
  const fakeApp = { cmdHelp() {}, quit() {} };
  const cmds = buildCommands(fakeApp);
  assert.ok(cmds.find((c) => c.name === 'help'));
  assert.ok(cmds.find((c) => c.name === 'quit'));
  const complete = slashCompleter(cmds);
  const items = complete('/he');
  assert.equal(items.length, 1);
  assert.equal(items[0].label, '/help');
  assert.equal(complete('/model x').length, 0);
  assert.equal(complete('plain text').length, 0);
  assert.ok(cmds.find((c) => c.name === 'q')); // alias
});

test('tools: read/write/edit/grep roundtrip in a temp dir', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'lacli-test-'));
  const ctx = { cwd: dir };
  try {
    const w = await runTool('write', JSON.stringify({ path: 'a/hello.txt', content: 'line one\nline two\n' }), ctx);
    assert.ok(w.startsWith('Wrote'));
    const r = await runTool('read', JSON.stringify({ path: 'a/hello.txt' }), ctx);
    assert.ok(r.includes('line one'));
    const e = await runTool('edit', JSON.stringify({ path: 'a/hello.txt', old_string: 'line two', new_string: 'line 2' }), ctx);
    assert.ok(e.startsWith('Edited'));
    const g = await runTool('grep', JSON.stringify({ pattern: 'line 2' }), ctx);
    assert.ok(g.includes('hello.txt:2'));
    const gl = await runTool('glob', JSON.stringify({ pattern: '**/*.txt' }), ctx);
    assert.ok(gl.includes('a/hello.txt'));
    // escape attempt blocked
    const esc = await runTool('write', JSON.stringify({ path: '../../etc/evil', content: 'x' }), ctx);
    assert.ok(esc.startsWith('Error'));
    // unknown tool
    assert.ok((await runTool('nope', '{}', ctx)).includes('unknown'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tools: bash runs and reports exit codes', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'lacli-bash-'));
  try {
    const ok = await runTool('bash', JSON.stringify({ command: 'echo hi' }), { cwd: dir });
    assert.ok(ok.includes('hi'));
    const fail = await runTool('bash', JSON.stringify({ command: 'exit 3' }), { cwd: dir });
    assert.ok(fail.includes('exit 3'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('config: listAllModels merges providers and tags each model', async () => {
  const { Config } = await import('../src/config.js');
  const cfg = new Config();
  // Controlled registry: one static provider, one dynamic provider whose
  // live discovery fails fast (connection refused) and contributes nothing.
  cfg.providers = {
    static1: { kind: 'openai', baseURL: 'http://127.0.0.1:1/v1', models: [{ id: 'm1', label: 'M1' }] },
    dynamic1: { kind: 'openai', baseURL: 'http://127.0.0.1:1/v1', models: [] },
  };
  const all = await cfg.listAllModels();
  assert.deepEqual(all, [{ id: 'm1', label: 'M1', provider: 'static1' }]);
});

test('config: unknown provider falls back', async () => {
  const { Config } = await import('../src/config.js');
  const cfg = new Config();
  cfg.provider = 'custom';
  assert.equal(cfg.providerDef.name.includes('Custom'), true);
  assert.throws(() => cfg.setProvider('nope'));
});

test('config: user-defined providers merge into the registry', async () => {
  const { allProviders, PROVIDERS } = await import('../src/config.js');
  // Built-ins untouched when no user file is given.
  assert.deepEqual(Object.keys(allProviders()), Object.keys(PROVIDERS));
  const merged = allProviders({
    providers: {
      mycorp: { kind: 'openai', baseURL: 'https://ai.mycorp.example/v1', defaultModel: 'm1' },
    },
  });
  assert.equal(merged.mycorp.defaultModel, 'm1');
  assert.equal(merged.ollama, PROVIDERS.ollama);
  // Malformed entries are ignored, not merged.
  const bad = allProviders({ providers: { x: 'nope', y: { noKind: true }, z: null } });
  assert.equal('x' in bad, false);
  assert.equal('y' in bad, false);
  assert.equal('z' in bad, false);
});

// --- cross-agent resume -----------------------------------------------------

test('resume: discovers LaCLI, Claude, Vibe, Goose and Aider caches for cwd', async () => {
  const { discoverSessions, resumeLatest } = await import('../src/resume.js');
  const root = mkdtempSync(join(tmpdir(), 'lacli-resume-'));
  const home = join(root, 'home');
  const cwd = join(root, 'project');
  const sessionsDir = join(home, '.local', 'share', 'lacli', 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const put = (p, s) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, s); };

  // Unrelated folder must be ignored.
  put(join(sessionsDir, 'old.json'), JSON.stringify({
    id: 'old', cwd: join(root, 'other'), updated: '2030-01-01T00:00:00.000Z',
    messages: [{ role: 'user', content: 'other project' }], transcript: [],
  }));
  put(join(sessionsDir, 'own.json'), JSON.stringify({
    id: 'own', cwd, updated: '2026-12-01T10:00:00.000Z',
    messages: [{ role: 'user', content: 'laCLI work' }],
    transcript: [{ role: 'user', text: 'laCLI work' }],
  }));

  // Claude JSONL
  const claudeFile = join(home, '.claude', 'projects', '-proj', 'c1.jsonl');
  put(claudeFile, [
    JSON.stringify({ type: 'user', cwd, timestamp: '2026-12-02T10:00:00.000Z', message: { role: 'user', content: 'claude prompt' } }),
    JSON.stringify({ type: 'assistant', cwd, timestamp: '2026-12-02T10:01:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'claude answer' }] } }),
    JSON.stringify({ type: 'user', cwd, timestamp: '2026-12-02T10:02:00.000Z', message: { role: 'user', content: '<local-command-stdout>noise</local-command-stdout>' } }),
  ].join('\n') + '\n');

  // Vibe unified session
  const vibe = join(home, '.vibe', 'logs', 'session', 'unified', 'v1');
  put(join(vibe, 'meta.json'), JSON.stringify({
    title: 'Vibe task', end_time: '2026-12-03T10:00:00.000Z',
    environment: { working_directory: cwd },
  }));
  put(join(vibe, 'chunks', 'a.json'), JSON.stringify([
    { turn_index: 0, createdAt: 1, message: { role: 'user', content: [{ type: 'text', text: 'vibe prompt' }] } },
    { turn_index: 0, createdAt: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'vibe answer' }] } },
  ]));

  // Goose SQLite export as jsonl
  const gooseFile = join(home, '.local', 'share', 'goose', 'sessions', 'g1.jsonl');
  put(gooseFile, [
    JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'goose prompt' }] }),
    JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: 'goose answer' }] }),
  ].join('\n') + '\n');
  const old = new Date('2026-12-02T00:00:00.000Z');
  utimesSync(claudeFile, old, old);
  utimesSync(gooseFile, old, old);

  // Aider chat history inside cwd
  const aiderFile = join(cwd, '.aider.chat.history.md');
  put(aiderFile, '> aider prompt\n\naider answer\n');
  utimesSync(aiderFile, old, old);

  const found = await discoverSessions(cwd, sessionsDir, home);
  assert.deepEqual(found.map((c) => c.source).sort(), ['aider', 'claude', 'goose', 'lacli', 'vibe']);
  assert.equal(found.some((c) => c.id === 'old'), false);
  assert.equal(found.find((c) => c.source === 'vibe').updated, '2026-12-03T10:00:00.000Z');

  const latest = await resumeLatest(cwd, sessionsDir, home);
  assert.equal(latest.candidate.source, 'vibe');
  assert.deepEqual(latest.data.messages.map((m) => `${m.role}:${m.content}`), [
    'user:vibe prompt', 'assistant:vibe answer',
  ]);

  const claude = await resumeLatest(cwd, sessionsDir, home);
  assert.ok(claude.candidate);
  const claudeCandidate = found.find((c) => c.source === 'claude');
  const claudeData = await claudeCandidate.load();
  assert.deepEqual(claudeData.messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(claudeData.messages[0].content, 'claude prompt');
  assert.equal(claudeData.messages[1].content, 'claude answer');

  const aiderData = await found.find((c) => c.source === 'aider').load();
  assert.equal(aiderData.messages[0].content, 'aider prompt');
  const gooseData = await found.find((c) => c.source === 'goose').load();
  assert.equal(gooseData.messages[1].content, 'goose answer');
});

test('resume: OpenCode SQLite session/part normalization', async () => {
  const { execFileSync } = await import('node:child_process');
  const { discoverSessions } = await import('../src/resume.js');
  const root = mkdtempSync(join(tmpdir(), 'lacli-oc-'));
  const home = join(root, 'home');
  const cwd = join(root, 'project');
  const db = join(home, '.local', 'share', 'opencode', 'opencode.db');
  mkdirSync(join(db, '..'), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  try {
    execFileSync('python3', ['-c', `
import sqlite3, json, sys
db = sys.argv[1]
con = sqlite3.connect(db)
con.executescript('''
CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT);
CREATE TABLE session_part (message_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
''')
con.execute('INSERT INTO session_v2 VALUES (?,?,?,?,?)', ('ses_1', sys.argv[2], 'OC task', 1000, 1798000000000))
con.execute('INSERT INTO session_message VALUES (?,?,?,?,?)', ('m1', 'ses_1', 'user', 1, json.dumps({'text': 'oc prompt'})))
con.execute('INSERT INTO session_message VALUES (?,?,?,?,?)', ('m2', 'ses_1', 'assistant', 2, json.dumps({'content': []})))
con.execute('INSERT INTO session_part VALUES (?,?,?,?)', ('m2', 0, 'text', json.dumps({'type': 'text', 'text': 'oc answer'})))
con.commit()
`, db, cwd], { stdio: 'pipe' });
  } catch {
    return; // python3 sqlite3 unavailable; skip
  }
  const found = await discoverSessions(cwd, join(home, 'sessions'), home);
  assert.equal(found.length, 1);
  assert.equal(found[0].source, 'opencode');
  const data = await found[0].load();
  assert.deepEqual(data.messages.map((m) => `${m.role}:${m.content}`), [
    'user:oc prompt', 'assistant:oc answer',
  ]);
});

test('resume: CLI flags parse --continue/-c/--resume/-r and source filter', async () => {
  const { parseArgs } = await import('../src/app.js');
  for (const flag of ['--continue', '-c', '--resume', '-r']) {
    assert.equal(parseArgs([flag]).resume, true, flag);
    assert.equal(parseArgs(['hello', flag]).initialPrompt, 'hello', flag);
    assert.equal(parseArgs([flag, 'opencode']).resume, 'opencode', flag);
  }
  assert.equal(parseArgs(['--resume=vibe']).resume, 'vibe');
  assert.equal(parseArgs(['--continue=claude', 'do work']).initialPrompt, 'do work');
  assert.equal(parseArgs(['--no-resume']).noResume, true);
  assert.equal(parseArgs(['--theme=light']).theme, 'light');
});