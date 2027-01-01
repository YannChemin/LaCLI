import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { checkFile } from '../src/check.js';
import { Config } from '../src/config.js';
import { replaceOnce, runTool } from '../src/tools.js';
import { makeApp, tmp } from './fake.js';

const call = (cwd, name, args, ctx = {}) => runTool(name, JSON.stringify(args), { cwd, editChecks: true, ...ctx });

test('edit: nothing in the new text is special', () => {
  for (const s of ['$$', '$&', '$`', "$'", '$1', '$<a>', '$$x$$', "/tmp/x.$$; IFS=$'\\n'", '\\1']) {
    assert.deepEqual(replaceOnce('a X b', 'X', s), { text: `a ${s} b` }, s);
  }
  assert.match(replaceOnce('a a', 'a', 'b').error, /occurs 2 times/);
  assert.match(replaceOnce('a', 'b', 'c').error, /not found/);
  assert.match(replaceOnce('a', '', 'c').error, /empty/);
  assert.match(replaceOnce('a', 'a', 'a').error, /same/);
});

test('edit: line endings follow the file, and the rest keeps its bytes', () => {
  const win = 'one\r\ntwo\r\nthree\r\n';
  assert.equal(replaceOnce(win, 'one\ntwo', '1\n2\n2b').text, '1\r\n2\r\n2b\r\nthree\r\n');
  assert.equal(replaceOnce(win, 'two', '2\n2b').text, 'one\r\n2\r\n2b\r\nthree\r\n');
  assert.equal(replaceOnce(win, 'two\n', '').text, 'one\r\nthree\r\n');
  assert.equal(replaceOnce(win, 'one\r\n', 'one\n').text, 'one\ntwo\r\nthree\r\n', 'a \\r in the request is meant');
  assert.equal(replaceOnce('a\nb\r\nc\nd\n', 'c\nd', 'C\nD').text, 'a\nb\r\nC\nD\n', 'mixed: as around the place');
  assert.equal(replaceOnce('a\nb\n', 'a\nb', 'x\ny').text, 'x\ny\n');
  assert.match(replaceOnce(win, 'one\nthree', 'x').error, /not found/);
  assert.match(replaceOnce('a\r\nb\r\na\r\nb\r\n', 'a\nb', 'x').error, /occurs 2 times/);
});

test('edit: a file that is not UTF-8 is left alone, a byte order mark stays', async () => {
  const dir = tmp();
  const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
  writeFileSync(join(dir, 'l.txt'), latin);
  assert.match(await call(dir, 'edit', { path: 'l.txt', old_string: 'caf', new_string: 'x' }), /^Error: .*not UTF-8/);
  assert.deepEqual(readFileSync(join(dir, 'l.txt')), latin);
  writeFileSync(join(dir, 'b.txt'), '\uFEFFab\r\n');
  assert.equal(await call(dir, 'edit', { path: 'b.txt', old_string: 'b', new_string: 'c' }), 'Edited b.txt');
  assert.equal(readFileSync(join(dir, 'b.txt'), 'utf8'), '\uFEFFac\r\n');
  assert.equal(await call(dir, 'read', { path: 'b.txt' }).then((s) => s.includes('\r')), false);
});

test('check: errors are found, good files are not accused', async () => {
  const dir = tmp();
  const look = (name, text, checks) => { writeFileSync(join(dir, name), text); return checkFile(join(dir, name), { checks, cwd: dir }); };
  for (const [name, text, expected] of [
    ['a.sh', 'if true; then\n', /line \d/], ['a.sh', 'cat <<EOF\nhi\n', /here-document/],
    ['tool', '#!/usr/bin/env bash\nfoo( {\n', /syntax error/], ['tool', '#!/usr/bin/python3\nx = (\n', /SyntaxError/],
    ['a.py', 'def f():\nreturn 1\n', /a\.py:2: IndentationError/], ['a.py', 'return 1\n', /outside function/],
    ['a.js', 'const x = ;\n', /SyntaxError/], ['a.json', '{"a": 1,}', /JSON/],
  ]) assert.match(await look(name, text), expected, text);
  for (const [name, text] of [
    ['b.sh', 'a=(1 2); [[ $a == /* ]] && echo ok\n'], ['b.sh', 'shopt -s extglob\nrm +(a|b)\n'], ['b.py', 'print("\\d")\nasync def f(): await x\n'],
    ['b.js', 'import x from "y";\nawait x;\n'], ['b.mjs', 'export const a = 1;\n'], ['b.cjs', 'const a = require("b");\n'], ['b.json', '{"a": [1]}'],
  ]) assert.equal(await look(name, text), '', text);
  for (const [name, text] of [['tsconfig.json', '// c\n{}'], ['c.sh', '#!/bin/zsh\nfoo( {\n'], ['c.txt', 'if ('], ['c.c', 'int x']]) assert.equal(await look(name, text), null, name);
});

test('check: it never executes the file', async () => {
  const dir = tmp();
  for (const [name, text] of [['a.sh', 'touch ran'], ['a.js', 'require("fs").writeFileSync("ran", "")'], ['a.py', 'open("ran", "w")'], ['a', '#!/bin/sh\ntouch ran']]) {
    writeFileSync(join(dir, name), text);
    assert.equal(await checkFile(join(dir, name), { cwd: dir }), '');
  }
  writeFileSync(join(dir, 'tomllib.py'), 'open("ran", "w")');
  writeFileSync(join(dir, 'a.toml'), 'a = 1\n');
  assert.equal(await checkFile(join(dir, 'a.toml'), { cwd: dir }), '');
  assert.ok(!existsSync(join(dir, 'ran')));
});

test('check: own commands by extension, off per extension, off', async () => {
  const dir = tmp();
  const file = join(dir, "it's a.tex");
  writeFileSync(file, 'x');
  const at = (checks, f = file) => checkFile(f, { checks, cwd: dir });
  assert.match(await at({ '.tex': 'echo "bad $FILE"; exit 3' }), /^bad .*it's a\.tex$/);
  assert.equal(await at({ '.tex': 'true' }), '');
  assert.match(await at({ '.tex': 'exit 3' }), /exit 3/);
  writeFileSync(join(dir, 'a.sh'), 'if');
  assert.ok(await at({ '.tex': 'true' }, join(dir, 'a.sh')), 'the others stay');
  assert.equal(await at({ '.sh': false }, join(dir, 'a.sh')), null);
  assert.equal(await at(false, join(dir, 'a.sh')), null);
  assert.equal(new Config().editChecks, true);
});

test('check: the model hears about its own errors, and which were there before', async (t) => {
  const edit = (a, b) => ({ tool: 'edit', bash: { path: 'a.sh', old_string: a, new_string: b } });
  const app = await makeApp(t, [
    { tool: 'write', bash: { path: 'a.sh', content: 'echo a\n' } }, edit('echo a', 'if a'), edit('if a', 'if b'), edit('if b', 'echo $$'), { text: 'done' },
  ], { editChecks: true });
  app.cwd = tmp();
  await app.onSubmit('go');
  const results = app.messages.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.equal(results[0], 'Wrote 7 chars to a.sh');
  assert.match(results[1], /^Edited a\.sh\nCheck: this change left an error/);
  assert.match(results[2], /as it did before this change/);
  assert.match(results[3], /is gone\.$/);
  assert.equal(readFileSync(join(app.cwd, 'a.sh'), 'utf8'), 'echo $$\n');
});
