import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { folderNotes, placesUsed } from '../src/instructions.js';
import { CLEARED } from '../src/context.js';
import { expandPermissions } from '../src/policy.js';
import { makeApp, tmp } from './fake.js';

/** A folder with the given files. */
function tree(files) {
  const top = tmp();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(top, path, '..'), { recursive: true });
    writeFileSync(join(top, path), text);
  }
  return top;
}
const P = { 'p/AGENTS.md': 'p rule', 'p/CLAUDE.md': 'not this', 'p/sub/CLAUDE.md': 'sub rule', 'p/sub/a.js': 'a', 'p/b.js': 'b', 'q/c.js': 'c', 'AGENTS.md': 'top rule' };

test('folder notes: every folder on the way, the general one first, once', () => {
  const cwd = tree(P);
  const one = folderNotes('read', { path: 'p/sub/a.js' }, { cwd });
  assert.deepEqual(one.files.map((f) => relative(cwd, f)), ['p/AGENTS.md', 'p/sub/CLAUDE.md']);
  assert.match(one.text, /p rule[\s\S]*sub rule/);
  assert.ok(!/not this|top rule/.test(one.text));
  const messages = [{ role: 'tool', content: `x${one.text}` }];
  assert.equal(folderNotes('read', { path: 'p/b.js' }, { cwd, messages }).text, '');
  messages[0].content = CLEARED;
  assert.equal(folderNotes('read', { path: 'p/b.js' }, { cwd, messages }).files.length, 1, 'back after it was cleared');
  assert.equal(folderNotes('read', { path: 'q/c.js' }, { cwd }).text, '');
  assert.equal(folderNotes('read', { path: 'p/missing.js' }, { cwd }).text, '');
});

test('folder notes: which folders a command works in', () => {
  const cwd = tree(P);
  const used = (command) => folderNotes('bash', { command }, { cwd }).files.map((f) => relative(cwd, f)).join(' ');
  for (const c of ['cat p/b.js', 'sed -n 1,5p "p/b.js" | head', 'cd p && make', '(cd p; ls)', 'make -C p all', 'git -C p log -- b.js', `cat ${cwd}/p/b.js`, 'echo x > p/b.js', 'timeout 5 node p/b.js']) assert.equal(used(c), 'p/AGENTS.md', c);
  assert.equal(used('git -C p show sub/a.js'), 'p/AGENTS.md p/sub/CLAUDE.md');
  for (const c of ['ls', 'grep -rn rule p', 'find p -name "*.js"', 'ls p', 'cat p/*.js', 'echo "p/b.js is a file"', 'cat q/c.js', 'cd p', 'cat "unclosed', 'cat /etc/hostname', 'cd .. && ls']) assert.equal(used(c), '', c);
  for (const name of ['grep', 'glob', 'mcp_call']) assert.deepEqual(placesUsed(name, { path: 'p', pattern: 'x' }, cwd), { files: [], dirs: [] });
  assert.equal(folderNotes('bash', {}, { cwd }).text, '');
});

test('folder notes: what stays out', () => {
  const cwd = tree({ 'node_modules/m/AGENTS.md': 'm', 'node_modules/m/i.js': '', 'e/AGENTS.md': ' \n', 'e/x': '', 'l/x': '', 'k/x': '', 'k/CLAUDE.md': 'k rule', 'd/AGENTS.md': 'd', 'd/x': '' });
  const secret = join(tree({ key: 'SECRET' }), 'key');
  symlinkSync(secret, join(cwd, 'l', 'AGENTS.md'));
  symlinkSync('CLAUDE.md', join(cwd, 'k', 'AGENTS.md'));
  const text = (path, more) => folderNotes('read', { path }, { cwd, ...more }).text;
  assert.equal(text('node_modules/m/i.js'), '');
  assert.equal(text('e/x'), '');
  assert.equal(text('l/x'), '', 'a link out of the project');
  assert.match(text('k/x'), /k rule/);
  assert.equal(text('d/x', { allowed: () => false }), '');
  assert.equal(text(secret), '');
});

test('folder notes: long ones are cut, and a small window gets less', () => {
  const cwd = tree({ 'a/AGENTS.md': 'x'.repeat(50_000), 'a/f': '', 'a/b/AGENTS.md': 'y', 'a/b/f': '' });
  const big = folderNotes('read', { path: 'a/b/f' }, { cwd });
  assert.ok(big.text.length < 20_600 && /Beginning only/.test(big.text));
  assert.equal(big.files.length, 1, 'the next comes with the next call');
  assert.equal(folderNotes('read', { path: 'a/b/f' }, { cwd, messages: [{ role: 'tool', content: big.text }] }).files.length, 1);
  assert.ok(folderNotes('read', { path: 'a/f' }, { cwd, window: 8000 }).text.length < 3800);
});

test('folder notes: in a conversation, with the setting and the rules', async (t) => {
  const go = async (cfg, rules, replies) => {
    const app = await makeApp(t, [...replies, { text: 'done' }], cfg);
    app.cwd = tree(P);
    app.policy.cwd = app.cwd;
    app.policy.rules = expandPermissions(rules);
    const frame = JSON.stringify(app.requestFrame());
    await app.onSubmit('go');
    assert.equal(JSON.stringify(app.requestFrame()), frame, 'the start of the prompt stays');
    return app.messages.filter((m) => m.role === 'tool').map((m) => m.content);
  };
  const read = (path) => ({ tool: 'read', raw: JSON.stringify({ path }) });
  const [a, b] = await go({}, {}, [read('p/b.js'), { bash: { command: 'cat p/b.js' } }]);
  assert.match(a, /^ +1\| b\s+\[Instructions for work in .*\/p, from .*AGENTS\.md\]\n[\s\S]*p rule\n\[End/);
  assert.ok(b.includes('b') && !b.includes('rule'), b);
  assert.equal((await go({ instructions: false }, {}, [read('p/b.js')]))[0].trim(), '1| b');
  for (const effect of ['deny', 'ask']) assert.equal((await go({}, { read: { '*AGENTS.md': effect } }, [read('p/b.js')]))[0].trim(), '1| b', effect);
  const [own, next] = await go({}, {}, [read('p/AGENTS.md'), read('p/b.js')]);
  assert.equal(own.match(/p rule/g).length, 1, 'not repeated when it is what was read');
  assert.equal(next.trim(), '1| b');
});
