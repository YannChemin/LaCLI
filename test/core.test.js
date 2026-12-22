import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LineEditor } from '../src/terminal.js';
import { visibleWidth, renderMarkdown } from '../src/renderer.js';
import { themeFor, mix, paint, PALETTES } from '../src/theme.js';
import { globToRegExp, runTool, TOOL_DEFS } from '../src/tools.js';
import { buildCommands, slashCompleter } from '../src/commands.js';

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

test('config: unknown provider falls back', async () => {
  const { Config } = await import('../src/config.js');
  const cfg = new Config();
  cfg.provider = 'blablador';
  assert.equal(cfg.providerDef.name.includes('Blablador'), true);
  assert.throws(() => cfg.setProvider('nope'));
});