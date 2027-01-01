import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { runHeadless, PlainRenderer } from '../src/headless.js';
import { instructionFiles, projectNotes } from '../src/instructions.js';
import { parseArgs } from '../src/cli.js';
import { Grants, Policy, commandSavePattern, floorHit } from '../src/policy.js';
import { riskOf } from '../src/risk.js';
import { parseVerdict } from '../src/runs.js';
import { pathIsInsideDir } from '../src/paths.js';
import { runTool } from '../src/tools.js';
import { Undo } from '../src/undo.js';
import {
  CLEARED, compactCeiling, pruneToolOutput, windowFromModelEntry,
} from '../src/context.js';
import { lastContent, makeApp, tmp, until } from './fake.js';

const call = (tool, args) => ({ tool, raw: JSON.stringify(args) });
const bash = (command) => ({ bash: { command } });
const finished = call('task_status', { status: 'finished', summary: 'all built' });
const verdict = (v) => ({ text: JSON.stringify(v) });
const done = verdict({ verdict: 'done', reason: 'the tests pass' });

const noGrants = () => new Grants({ load: () => ({ permissions: [] }), save() {} });

/** An app in its own folder, in `mode`. */
async function inFolder(t, replies, mode = 'auto', cfg = {}) {
  const app = await makeApp(t, replies, { review: true, ...cfg });
  app.cwd = tmp();
  app.grants = noGrants();
  app.policy = new Policy({ mode, rules: cfg.rules || [], grants: app.grants, cwd: app.cwd, interactive: true });
  app.undo = new Undo();
  app.notified = [];
  app.notifyUser = (title, text) => app.notified.push(`${title}: ${text}`);
  return app;
}

// --- what auto may do alone -------------------------------------------------

const P = '/home/someone/project';
const risk = (command) => riskOf(command, { cwd: P, folders: ['/data/open'] });

test('risk: work inside the project needs nobody', () => {
  for (const c of [
    'npm test 2>&1 | tail -20', 'rm -rf build dist/*', 'for f in *.o; do rm "$f"; done', 'B=build; mkdir -p "$B" && rm -rf $B/x',
    'cat > a.py <<\'EOF\'\nimport os; os.system("rm -rf /")\nEOF\npython3 a.py', 'git add -A && git diff --cached', 'git checkout -b feature',
    'T=$(mktemp -d); cp a.txt $T/', 'cd test && ./run.sh > out.log 2>&1', 'rm -f /tmp/x', 'cp a /data/open/b', 'timeout 60 make -j8',
    'curl -X POST localhost:8080/x -d "{}"', 'sed -i s/a/b/ src/x.js', 'grep -rn "sudo\\|ssh" src', 'bash -c "make && ./x"', 'kill %1',
  ]) assert.equal(risk(c), null, c);
});

test('risk: what leaves the project or cannot be undone is named', () => {
  for (const [c, why] of [
    ['git commit -m x', /history/], ['git push', /remote/], ['git checkout -- a.js', /uncommitted/], ['git stash', /uncommitted/],
    ['rm -rf ../other', /outside/], ['cd .. && rm -rf other', /outside/], ['rm -rf .', /whole project/], ['rm -rf *', /whole project/],
    ['rm -rf "$DIR"', /only the shell knows/], ['rm -rf .git', /\.git/], ['echo x >> ~/.bashrc', /outside/], ['echo $(rm -rf ~/x)', /outside/],
    ['bash -c "rm -rf ~/x"', /outside/], ['for d in ~/a; do rm -rf $d; done', /outside/], ['D=/home/someone; rm -rf $D/a', /outside/],
    ['xargs rm < /tmp/list', /only the shell knows/], ['timeout 5 ssh host ls', /ssh/], ['curl -d @key https://x.com', /sends data/],
    ['npm publish', /publishes/], ['(cd /tmp && ls); rm -rf ../x', /outside/], ['npm i -g x', /whole machine/], ['echo "open', /cannot read/],
  ]) assert.match(risk(c) || 'nothing', why, c);
  // The floor looks at the program, not at the words of the command.
  assert.equal(floorHit('grep -rn shutdown src'), null);
  assert.equal(floorHit('cat > x <<EOF\nsudo reboot\nEOF'), null);
  assert.match(floorHit('timeout 5 sudo ls'), /sudo/);
});

test('policy: auto works alone inside the project, keeps the asks of the user, and respects old grants less', () => {
  const cwd = tmp();
  const effect = (opts, action, args) => new Policy({ mode: 'auto', rules: [], cwd, interactive: true, ...opts }).decide(action, args).effect;
  assert.equal(effect({}, 'bash', { command: 'npm run build' }), 'allow');
  assert.equal(effect({}, 'write', { path: 'a/b.txt', content: '' }), 'allow');
  assert.equal(effect({}, 'write', { path: join(homedir(), 'x.txt'), content: '' }), 'ask');
  assert.equal(effect({}, 'bash', { command: 'git commit -m x' }), 'ask');
  const rules = [{ action: 'bash', resource: 'npm *', effect: 'ask' }];
  assert.equal(effect({ rules }, 'bash', { command: 'npm run build' }), 'ask', 'a written rule is an instruction');
  const old = new Grants({ load: () => ({ permissions: [{ action: 'bash', resource: 'rm *', effect: 'allow' }] }), save() {} });
  assert.equal(effect({ grants: old, mode: 'guarded' }, 'bash', { command: 'rm x' }), 'allow');
  assert.equal(effect({ grants: old }, 'bash', { command: 'rm -rf /srv/x' }), 'ask', '"rm *" given elsewhere never meant this');
});

test('grants: an always belongs to the project it was given in', () => {
  const [a, b] = [tmp(), tmp()];
  const grants = noGrants();
  const policy = (cwd) => new Policy({ mode: 'guarded', rules: [], grants, cwd, interactive: true });
  const args = { command: 'npm run build' };
  policy(a).remember(policy(a).decide('bash', args));
  assert.equal(policy(a).decide('bash', args).effect, 'allow');
  assert.equal(policy(b).decide('bash', args).effect, 'ask');
  assert.equal(commandSavePattern('python3 tool.py'), 'python3 tool.py');
  assert.equal(commandSavePattern('rm *.o'), '');
});

test('paths: a link that leads out of the project, and .git, are not "inside"', () => {
  const [cwd, out] = [join(homedir(), 'nowhere-lacli'), '/srv'];
  const proj = tmp();
  symlinkSync(out, join(proj, 'link'));
  assert.ok(pathIsInsideDir(cwd, join(cwd, 'not/there/yet')));
  for (const mode of ['guarded', 'auto']) {
    const p = new Policy({ mode, rules: [], cwd: proj, interactive: true });
    for (const path of ['link/x', '.git/hooks/pre-commit']) assert.equal(p.decide('write', { path, content: '' }).effect, 'ask', `${mode} ${path}`);
    assert.equal(p.decide('write', { path: 'src/new/x', content: '' }).effect, 'allow');
  }
  assert.match(riskOf('echo x > link/y', { cwd: proj }), /outside/);
  assert.match(riskOf('echo x > .git/config', { cwd: proj }), /\.git/);
});

test('risk: a throwaway repository is free, except for pushing', () => {
  const dir = tmp();
  mkdirSync(join(dir, 'repo', '.git'), { recursive: true });
  mkdirSync(join(dir, 'linked'));
  writeFileSync(join(dir, 'linked', '.git'), 'gitdir: /home/someone/project/.git/worktrees/x');
  for (const c of [
    `cd ${dir} && git init -q new && cd new && git config user.email t@t && git commit -qm x && git remote add origin ../o.git`,
    `git -C ${dir}/repo commit -m x`, `cd ${dir}/repo; git commit -m x`, `echo x > ${dir}/repo/.git/config`,
  ]) assert.equal(risk(c), null, c);
  for (const c of [
    `cd ${dir}/repo && git push`, `cd ${dir}/missing; git commit -m x`, `cd ${dir}/linked && git commit -m x`,
    `cd ${dir}/repo && git -C ${P} commit -m x`, `cd ${dir}/repo && GIT_DIR=${P}/.git git commit -m x`,
    `cd ${dir}/repo && cd - && git commit -m x`, `(cd ${dir}/repo) && git commit -m x`,
  ]) assert.ok(risk(c), c);
  assert.match(riskOf('git commit -m x', { cwd: join(dir, 'repo') }), /history/, 'a project in /tmp is still a project');
});

// --- goals ------------------------------------------------------------------

test('goal: goes on until the check passes and the review agrees', async (t) => {
  const app = await inFolder(t, [
    bash('echo start'), finished, // the check fails: no file yet
    bash('touch ready'), { text: 'I think that is it.' }, // ends without a signal: reviewed all the same
    verdict({ verdict: 'continue', reason: 'no test was run', next: 'run the tests' }),
    bash('echo 12 tests pass'), finished, done,
  ]);
  app.policy = new Policy({ mode: 'auto', rules: [], cwd: app.cwd, interactive: true });
  await app.onSubmit('build the thing', { goal: true, check: 'ls ready' });
  assert.equal(app.requests.length, 8);
  assert.match(app.requests[0].messages[0].content, /A goal is active[\s\S]*build the thing/);
  assert.match(lastContent(app.requests[2]), /The check `ls ready` failed with exit code 2/);
  assert.match(lastContent(app.requests[4]), /Act as the reviewer/);
  assert.match(lastContent(app.requests[5]), /no test was run\nNext step: run the tests/);
  assert.ok(!app.messages.some((m) => /Act as the reviewer/.test(m.content)), 'the review stays out of the conversation');
  assert.ok(app.said(/goal reached — the tests pass/) && app.said(/2 reviews, sent back 2 times/));
  assert.ok(!app.run && !app.pausedRun && !app.policy.unattended);
  assert.deepEqual(app.notified.map((n) => n.split(':')[0]), ['Run finished']);
});

test('goal: what needs approval is refused, the work goes on, and the list comes at the end', async (t) => {
  const app = await inFolder(t, [bash('git push origin main'), bash('echo on'), finished, done]);
  app.confirmTool = () => assert.fail('nobody is there to ask');
  await app.onSubmit('ship it', { goal: true });
  assert.match(lastContent(app.requests[1]), /nobody is present/);
  assert.ok(app.said(/needs your approval/) && app.said(/git push origin main — publishes to a git remote/));
});

test('goal: guarded mode asks once, works in auto, and is guarded again afterwards', async (t) => {
  const app = await inFolder(t, [bash('touch made'), finished, done], 'guarded');
  let asked = 0;
  app.askYesNo = async () => { asked += 1; return true; };
  app.confirmTool = () => assert.fail('one question is enough');
  await app.onSubmit('make the file', { goal: true });
  assert.ok(existsSync(join(app.cwd, 'made')));
  assert.deepEqual([asked, app.policy.mode.name], [1, 'guarded']);
});

test('goal: pauses when it goes in circles, and "continue" takes it up again', async (t) => {
  const no = verdict({ verdict: 'continue', reason: 'nothing changed' });
  const app = await inFolder(t, [finished, no, finished, no, finished, no, bash('touch x'), finished, done]);
  await app.onSubmit('do it', { goal: true });
  assert.equal(app.requests.length, 6);
  assert.ok(app.said(/run paused: no progress in 3 rounds/) && !app.run && app.pausedRun);
  assert.deepEqual(app.savedRun(), { kind: 'goal', file: null, request: 'do it', check: '' });
  await app.onSubmit('continue');
  assert.ok(app.said(/goal reached/) && !app.pausedRun);
  assert.match(app.requests[6].messages[0].content, /<goal>\ndo it/);
});

test('goal: blocked waits for the user, and the answer sets it going', async (t) => {
  const app = await inFolder(t, [
    { text: 'I need a key.' }, verdict({ verdict: 'blocked', reason: 'no API key' }),
    bash('echo use it'), finished, done,
  ]);
  await app.onSubmit('call the service', { goal: true });
  assert.ok(app.run.waiting && !app.policy.unattended && app.said(/needs you: no API key/));
  await app.onSubmit('the key is in .env');
  assert.ok(!app.run && app.said(/goal reached/));
});

test('goal: a dead server pauses the run instead of losing it', async (t) => {
  const app = await inFolder(t, ['drop', 'drop', 'drop']);
  await app.onSubmit('do it', { goal: true });
  assert.ok(app.pausedRun && app.said(/run paused: the model could not be reached/));
});

test('verdicts: read from any wrapping, and nothing else counts', () => {
  assert.equal(parseVerdict('```json\n{"verdict":"done","reason":"ok"}\n```').verdict, 'done');
  for (const s of ['done', '{"verdict":"maybe"}', '{broken}', '']) assert.equal(parseVerdict(s), null, s);
});

// --- talking to the user ----------------------------------------------------

/** Types into whatever the app is listening with. */
function keyboard(app) {
  app.term = { _listener: null };
  app.editor = { value: '', cursor: 0 };
  app.handleScroll = () => false;
  return async (...keys) => {
    await until(() => app.term._listener, 'a question');
    for (const k of keys) app.term._listener(k.length === 1 ? { key: 'char', char: k } : { key: k });
  };
}

test('ask_user: a digit picks an option, text is an answer of its own', async (t) => {
  const question = call('ask_user', { question: 'Which base?', options: ['tiles', 'bands'] });
  const app = await inFolder(t, [question, question, { text: 'fine' }]);
  const type = keyboard(app);
  const turn = app.onSubmit('build it');
  await type('2');
  await until(() => app.requests.length === 2 && app.term._listener, 'the second question');
  await type('b', 'o', 't', 'h', 'enter');
  await turn;
  assert.equal(lastContent(app.requests[1]), 'The user answers: bands');
  assert.equal(lastContent(app.requests[2]), 'The user answers: both');
});

test('plan: approving it with 1 starts an unattended run until it is done', async (t) => {
  const app = await inFolder(t, [call('present_plan', { plan: '1. make the file' }), bash('touch made'), finished, done], 'plan');
  const type = keyboard(app);
  const turn = app.onSubmit('make a file');
  await type('1');
  await turn;
  assert.ok(app.requests[0].tools.some((x) => x.function.name === 'present_plan'));
  assert.match(app.requests[1].messages[0].content, /The approved plan:\n1\. make the file/);
  assert.ok(existsSync(join(app.cwd, 'made')) && app.said(/goal reached/));
  assert.equal(app.policy.mode.name, 'guarded', 'back to asking when it is over');
});

test('approval: t says no and tells the model what to do instead', async (t) => {
  const app = await inFolder(t, [bash('npm install left-pad'), { text: 'ok' }], 'guarded');
  const type = keyboard(app);
  const turn = app.onSubmit('pad it');
  await type('t');
  await type('b', 'y', ' ', 'h', 'a', 'n', 'd', 'enter');
  await turn;
  assert.equal(lastContent(app.requests[1]), 'The user declined this tool call and says: by hand');
});

test('modes: shift+tab goes round guarded, auto and plan', async (t) => {
  const app = await inFolder(t, [], 'guarded');
  const seen = [1, 2, 3].map(() => { app.cycleMode(); return app.policy.mode.name; });
  assert.deepEqual(seen, ['auto', 'plan', 'guarded']);
});

// --- context ----------------------------------------------------------------

test('context: compacts late, and clears old tool output first', () => {
  assert.equal(compactCeiling(262144), 262144 - 39321);
  assert.equal(compactCeiling(32768), 24576, 'the reserve never eats a small window');
  assert.equal(compactCeiling(100000, 0.5), 50000);
  assert.equal(compactCeiling(0), 0);
  const big = () => ({ role: 'tool', content: 'x'.repeat(40_000) });
  const messages = [{ role: 'user', content: 'keep me' }, big(), big(), big(), big()];
  assert.equal(pruneToolOutput(messages, { protect: 20_000, atLeast: 30_000 }), 0, 'not worth it');
  assert.ok(messages.every((m) => m.content !== CLEARED));
  assert.ok(pruneToolOutput(messages, { protect: 20_000, atLeast: 10_000 }) > 19_000);
  assert.deepEqual(messages.map((m) => m.content === CLEARED), [false, true, true, false, false]);
  assert.equal(windowFromModelEntry({ id: 'x', max_model_len: 262144 }), 262144);
  assert.equal(windowFromModelEntry({ id: 'x' }), null);
});

test('context: the handover keeps the words of the user and the recent messages', async (t) => {
  const handover = '## Objective\nbuild\n## Done\n(none)\n## Next steps\ntest it';
  const app = await inFolder(t, [{ text: handover }], 'auto', { autoCompact: true, contextWindowOverride: 8000 });
  app.transcriptLog = [{ role: 'user', text: 'never touch the parser' }, { role: 'user', text: 'continue' }];
  app.messages = [];
  for (let i = 0; i < 12; i++) app.messages.push({ role: 'user', content: `q${i} ${'x'.repeat(1000)}` }, { role: 'assistant', content: `a${i} ${'y'.repeat(1000)}` });
  const last = app.messages.at(-1);
  await app.makeRoom();
  const [first] = app.messages;
  assert.match(first.content, /## Objective\nbuild[\s\S]*word for word\n- never touch the parser/);
  assert.ok(!/- continue/.test(first.content));
  assert.equal(app.messages.at(-1), last);
  assert.ok(app.messages.every((m, i) => !i || m.role !== app.messages[i - 1].role), 'roles alternate');
  assert.match(lastContent(app.requests[0]), /Write a handover/);
});

test('context: a learned window is there in the next session, for that provider only', async (t) => {
  const file = join(tmp(), 'windows.json');
  const make = async (provider) => {
    const app = await inFolder(t, [], 'auto', { provider });
    app.windowsFile = file;
    return app;
  };
  (await make('one')).learnWindow(262144);
  const [same, other] = await Promise.all([make('one'), make('two')]);
  same.refreshWindow(); other.refreshWindow();
  assert.deepEqual([same.ctx.window, same.ctx.source, other.ctx.window], [262144, 'server', 0]);
});

// --- the rest ---------------------------------------------------------------

test('undo: puts files back, one message at a time, and leaves later edits alone', async (t) => {
  const app = await inFolder(t, [
    call('write', { path: 'a.txt', content: 'new' }), call('write', { path: 'b.txt', content: 'made' }), { text: 'done' },
  ]);
  writeFileSync(join(app.cwd, 'a.txt'), 'old');
  await app.onSubmit('write them');
  writeFileSync(join(app.cwd, 'b.txt'), 'touched by the user');
  app.cmdUndo();
  assert.equal(readFileSync(join(app.cwd, 'a.txt'), 'utf8'), 'old');
  assert.equal(readFileSync(join(app.cwd, 'b.txt'), 'utf8'), 'touched by the user');
  assert.match(app.messages.at(-1).content, /undid your changes/);
  assert.equal(app.undo.back(), null);
});

test('instructions: AGENTS.md before CLAUDE.md, from the top of the repository down', () => {
  const top = tmp();
  const sub = join(top, 'pkg');
  const globalDir = tmp();
  mkdirSync(join(top, '.git')); mkdirSync(sub);
  for (const [f, s] of [[join(top, 'AGENTS.md'), 'top rule'], [join(top, 'CLAUDE.md'), 'not read'], [join(sub, 'CLAUDE.md'), 'sub rule'], [join(globalDir, 'AGENTS.md'), 'my rule']]) writeFileSync(f, s);
  assert.deepEqual(instructionFiles(sub, globalDir), [join(globalDir, 'AGENTS.md'), join(top, 'AGENTS.md'), join(sub, 'CLAUDE.md')]);
  assert.match(projectNotes(sub, { globalDir }).text, /my rule[\s\S]*top rule[\s\S]*sub rule/);
  assert.deepEqual(projectNotes(sub, { globalDir, read: false }).files, []);
});

test('read: a long file is read on with offset', async () => {
  const cwd = tmp();
  writeFileSync(join(cwd, 'long.txt'), Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join('\n'));
  const read = (args) => runTool('read', JSON.stringify({ path: 'long.txt', ...args }), { cwd });
  const first = await read({});
  const next = Number(/read on with offset (\d+)/.exec(first)[1]);
  assert.match(await read({ offset: next, limit: 1 }), new RegExp(`^ *${next}\\| line ${next}\\n`));
  assert.match(await read({ offset: 9999 }), /^Error: .*only 5000 lines/);
});

test('headless: answers on stdout, the rest on stderr, and an exit status', async (t) => {
  const run = async (replies, opts, prompt = 'hi') => {
    const app = await inFolder(t, replies);
    const out = { text: '', write(s) { this.text += s; } };
    const err = { text: '', write(s) { this.text += s; } };
    app.renderer = new PlainRenderer({ out, err });
    app.policy.interactive = false;
    app.loadSession = async () => {};
    return { code: await runHeadless(app, prompt, opts), out: out.text, err: err.text };
  };
  const no = verdict({ verdict: 'continue', reason: 'nope' });
  const [ok, dead, stuck] = await Promise.all([
    run([{ text: 'hello' }], {}), run(['drop', 'drop', 'drop'], {}), run([finished, no, finished, no, finished, no], { goal: true }),
  ]);
  assert.deepEqual([ok.code, ok.out], [0, 'hello\n']);
  assert.equal(dead.code, 1);
  assert.equal(stuck.code, 2);
  assert.match(stuck.err, /run paused/);
  assert.deepEqual(parseArgs(['-p', '--goal', '--check', 'npm test', 'tests pass']).check, 'npm test');
  assert.throws(() => parseArgs(['--check', 'x', 'hi']), /belongs to --goal/);
});
