import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { Snapshots, pruneSnapshots } from '../src/snapshot.js';
import { Undo } from '../src/undo.js';
import { makeApp, tmp, until } from './fake.js';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** A folder with files, and an agent in miniature: sh() runs a command between two snapshots. */
function project(t, files = {}, { repo = true, sub = '.', limits } = {}) {
  const top = realpathSync(tmp());
  const put = (name, text) => { mkdirSync(dirname(join(top, name)), { recursive: true }); writeFileSync(join(top, name), text); };
  for (const [name, text] of Object.entries(files)) put(name, text);
  if (repo) { git(top, 'init', '-q'); git(top, 'add', '-A'); git(top, 'commit', '-qm', 'x', '--allow-empty'); }
  const cwd = join(top, sub);
  const snaps = new Snapshots({ cwd, base: tmp(), limits });
  t.after(() => snaps.close());
  const undo = new Undo();
  undo.begin('first');
  return {
    top, cwd, snaps, undo, put,
    text: (name) => (existsSync(join(top, name)) ? readFileSync(join(top, name), 'utf8') : null),
    sh: async (command) => {
      const a = await snaps.capture();
      assert.ok(a, snaps.off);
      const r = spawnSync('bash', ['-c', command], { cwd, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      undo.command(await snaps.diff(a, await snaps.capture()));
    },
  };
}
const short = (top, list) => list.map((f) => f.replace(`${top}/`, '')).sort();

for (const repo of [true, false]) {
  test(`undo: whatever a command did to files, and back again (${repo ? 'git' : 'no git'})`, async (t) => {
    const p = project(t, { 'a.txt': 'a\r\n$$ é\n', 'b/c.txt': 'c', 'b/d.txt': 'd', 'run.sh': 'echo', "we ird\n'n.txt": 'w', 'same.txt': 's' }, { repo });
    chmodSync(join(p.top, 'b/c.txt'), 0o600);
    const list = () => spawnSync('bash', ['-c', "find . -path ./.git -prune -o \\( -type f -o -type l \\) -printf '%P %m %l\\n' -type f -exec sha1sum {} + | sort"], { cwd: p.top, encoding: 'utf8' }).stdout;
    const before = list();
    await p.sh("sed -i s/a/A/ a.txt; rm -r b; chmod +x run.sh; printf 1 > new.txt; mkdir -p x/y; ln -s ../a.txt x/y/l; rm we*; touch same.txt");
    await p.sh('echo more >> new.txt; echo z > b');
    const after = list();
    const back = p.undo.back();
    assert.deepEqual(back.skipped, []);
    assert.equal(list(), before);
    assert.equal(statSync(join(p.top, 'b/c.txt')).mode & 0o777, 0o600, 'a private file stays private');
    assert.deepEqual(short(p.top, back.removed), ['b', 'new.txt', 'x/y/l']);
    assert.equal(p.undo.back(), null);
    assert.deepEqual(p.undo.forward().skipped, []);
    assert.equal(list(), after);
    assert.equal(readlinkSync(join(p.top, 'x/y/l')), '../a.txt');
    p.undo.back();
    assert.equal(list(), before);
  });
}

test('undo: what someone else changed is left alone', async (t) => {
  const p = project(t, { 'mine.txt': '1', 'between.txt': '1', 'later.txt': '1', 'gone.txt': '1', 'ok.txt': '1' });
  p.put('mine.txt', 'the user, before the command');
  await p.sh('echo 2 > between.txt; echo 2 > later.txt; echo 2 > ok.txt; rm gone.txt; echo 2 > made.txt');
  p.put('between.txt', 'the user');
  p.put('user.txt', 'the user');
  await p.sh('echo 3 >> between.txt');
  p.put('later.txt', 'the user'); p.put('gone.txt', 'the user'); p.put('made.txt', 'the user');
  const res = p.undo.back();
  assert.deepEqual(short(p.top, res.skipped), ['between.txt', 'gone.txt', 'later.txt', 'made.txt']);
  assert.deepEqual(short(p.top, res.restored), ['ok.txt']);
  assert.deepEqual(['mine.txt', 'between.txt', 'later.txt', 'gone.txt', 'made.txt', 'user.txt'].map(p.text),
    ['the user, before the command', 'the user3\n', 'the user', 'the user', 'the user', 'the user']);
});

test('undo: nothing is written or removed through a link that took the place of a folder', async (t) => {
  const p = project(t, { 'd/f.txt': 'f', 'd/g.txt': 'g' });
  const other = realpathSync(tmp());
  writeFileSync(join(other, 'f.txt'), 'other'); writeFileSync(join(other, 'n.txt'), 'n');
  await p.sh("echo 2 > d/f.txt; rm d/g.txt; echo n > d/n.txt");
  spawnSync('bash', ['-c', `mv d was; ln -s ${other} d`], { cwd: p.top });
  const res = p.undo.back();
  assert.deepEqual(res.restored, []);
  assert.deepEqual(readdirSync(other).sort(), ['f.txt', 'n.txt']);
  assert.equal(readFileSync(join(other, 'f.txt'), 'utf8'), 'other');
});

test('undo: a folder that the agent replaced by a link comes back', async (t) => {
  const p = project(t, { 'd/f.txt': 'f' });
  const other = realpathSync(tmp());
  writeFileSync(join(other, 'f.txt'), 'other');
  await p.sh(`rm -r d; ln -s ${other} d`);
  await p.sh('echo x > y.txt');
  assert.deepEqual(p.undo.back().skipped, []);
  assert.ok(!lstatSync(join(p.top, 'd')).isSymbolicLink());
  assert.equal(p.text('d/f.txt'), 'f');
  assert.equal(readFileSync(join(other, 'f.txt'), 'utf8'), 'other');
});

test('undo: the repository of the project is never touched, and git commands are undone as far as files go', async (t) => {
  const p = project(t, { 'a.txt': 'one\r\n', '.gitattributes': '*.txt text eol=crlf filter=x\n' });
  p.put('a.txt', 'two\r\n'); // not committed
  p.put('new.txt', 'n');
  git(p.top, 'add', 'new.txt');
  const index = () => readFileSync(join(p.top, '.git/index')).toString('hex');
  const was = [index(), git(p.top, 'rev-parse', 'HEAD')];
  const objects = () => git(p.top, 'count-objects', '-v');
  const had = objects();
  await p.sh('rm a.txt');
  p.undo.back();
  assert.deepEqual([index(), git(p.top, 'rev-parse', 'HEAD'), objects()], [...was, had]);
  assert.equal(p.text('a.txt'), 'two\r\n');
  await p.sh('git reset -q --hard'); // the classic way to lose work
  assert.equal(p.text('new.txt'), null);
  p.undo.back();
  assert.deepEqual([p.text('a.txt'), p.text('new.txt')], ['two\r\n', 'n']);
});

test('undo: from a subfolder, with ignore rules from above; only that folder counts', async (t) => {
  const p = project(t, { '.gitignore': '*.log\n/pkg/forced.log\n', 'up.txt': 'u', 'pkg/a.txt': 'a', 'other/b.txt': 'b' }, { sub: 'pkg' });
  p.put('pkg/forced.log', 'tracked'); git(p.top, 'add', '-f', 'pkg/forced.log');
  p.put('pkg/x.log', 'ignored');
  await p.sh('echo 2 > a.txt; echo 2 > x.log; echo 2 > forced.log; echo 2 > ../up.txt');
  p.undo.back();
  assert.deepEqual(['pkg/a.txt', 'pkg/x.log', 'pkg/forced.log', 'up.txt'].map(p.text), ['a', '2\n', 'tracked', '2\n']);
});

test('undo: large files and inner repositories are left, and large ones named', async (t) => {
  const p = project(t, { 'a.txt': 'a', 'big.bin': 'x'.repeat(3000), 'grow.txt': 'g' }, { limits: { file: 1000 } });
  mkdirSync(join(p.top, 'inner')); git(join(p.top, 'inner'), 'init', '-q'); p.put('inner/i.txt', 'i');
  await p.sh(`echo 2 > inner/i.txt; echo more >> big.bin; printf '%2000s' y > grow.txt; echo 2 > a.txt`);
  const res = p.undo.back();
  assert.deepEqual(short(p.top, res.missed), ['big.bin', 'grow.txt']);
  assert.deepEqual(short(p.top, res.restored), ['a.txt']);
  assert.equal(p.text('grow.txt').length, 2000, 'not removed, though its old text is lost to /undo');
  assert.equal(p.text('inner/i.txt'), '2\n');
});

test('snapshots: off where a folder is too general or too large, and the command still runs', async (t) => {
  for (const cwd of ['/', homedir(), tmpdir()]) assert.match(new Snapshots({ cwd, base: tmp() }).off, /too general/);
  const inner = tmp(); mkdirSync(join(inner, 'data'));
  assert.match(new Snapshots({ cwd: inner, base: join(inner, 'data') }).off, /data of LaCLI/);
  const app = await makeApp(t, [{ bash: { command: 'echo hi > out.txt' } }, { text: 'ok' }]);
  app.cwd = tmp(); app.undo = new Undo();
  for (const f of 'abc') writeFileSync(join(app.cwd, f), f);
  app.snapshots = new Snapshots({ cwd: app.cwd, base: tmp(), limits: { files: 2 } });
  await app.onSubmit('go');
  assert.equal(readFileSync(join(app.cwd, 'out.txt'), 'utf8'), 'hi\n');
  assert.equal(app.shown.filter((s) => /covers only the write and edit tools here: it has too many files/.test(s)).length, 1);
  assert.equal(app.undo.back(), null);
});

test('undo: in a conversation, one message is one step, tools and commands together', async (t) => {
  const app = await makeApp(t, [
    { bash: { command: 'echo 1 > a.txt; rm old.txt' } }, { tool: 'write', bash: { path: 'a.txt', content: 'two' } },
    { bash: { command: 'echo 3 >> a.txt' } }, { text: 'done' },
    { bash: { command: 'echo later > b.txt; (sleep 0.4; echo job > job.txt) & sleep 0.1' } }, { text: 'done' }, { text: 'seen' },
  ]);
  app.cwd = tmp(); app.undo = new Undo();
  writeFileSync(join(app.cwd, 'old.txt'), 'old');
  app.snapshots = new Snapshots({ cwd: app.cwd, base: tmp() });
  t.after(() => app.snapshots.close());
  await app.onSubmit('one');
  await app.onSubmit('two');
  await until(() => existsSync(join(app.cwd, 'job.txt')) && app.idle(), 'the job');
  app.cmdUndo();
  assert.deepEqual(readdirSync(app.cwd).sort(), ['a.txt', 'job.txt'], 'a job in the background is not followed');
  app.cmdUndo();
  assert.deepEqual(readdirSync(app.cwd).sort(), ['job.txt', 'old.txt']);
  app.cmdUndo(true);
  assert.equal(readFileSync(join(app.cwd, 'a.txt'), 'utf8'), 'two3\n');
  assert.match(app.messages.at(-1).content, /brought your changes back/);
});

test('snapshots: the store is private, goes with the session, and leftovers are removed', async (t) => {
  const p = project(t, { 'a.txt': 'a' });
  await p.sh('echo 2 > a.txt');
  const { dir, base } = p.snaps;
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  p.snaps.close();
  assert.ok(!existsSync(dir));
  const gone = spawnSync('true').pid;
  for (const n of [`${gone}-0123abcd`, `${process.pid}-0123abcd`, 'notes']) mkdirSync(join(base, n));
  pruneSnapshots(base);
  assert.deepEqual(readdirSync(base).sort(), [`${process.pid}-0123abcd`, 'notes'].sort());
});
