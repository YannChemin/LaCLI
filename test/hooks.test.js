import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterTool, beforeTool, hooksFor, readHooks, whenDone } from '../src/hooks.js';
import { PlainRenderer, runHeadless } from '../src/headless.js';
import { Undo } from '../src/undo.js';
import { makeApp, sleep, tmp, until } from './fake.js';

const H = (setting) => { const { hooks, errors } = readHooks(setting); assert.deepEqual(errors, []); return hooks; };
const write = (path, content) => ({ tool: 'write', raw: JSON.stringify({ path, content }) });
const results = (app) => app.messages.filter((m) => m.role === 'tool').map((m) => m.content);

test('hooks: the setting is read strictly', () => {
  assert.deepEqual(readHooks(undefined), { hooks: { before: [], after: [], done: [] }, errors: [] });
  const ok = H({ before: { run: 'a', tool: 'bash', match: 'rm *' }, after: [{ run: 'b', tool: ['write', 'edit'], timeout: 5 }], done: 'c' });
  assert.deepEqual([ok.before[0].tools, ok.after[0].seconds, ok.done[0].run], [['bash'], 5, 'c']);
  for (const bad of ['x', [], { befor: [] }, { before: [{}] }, { before: [{ run: 'x', tools: 'bash' }] }, { before: [{ run: 'x', tool: 'Bash' }] },
    { before: [{ run: 'x', match: 3 }] }, { after: [{ run: 'x', timeout: 'soon' }] }, { done: [{ run: 'x', match: 'y' }] }]) assert.equal(readHooks(bad).errors.length, 1, JSON.stringify(bad));
});

test('hooks: which calls they are for', () => {
  const cwd = tmp();
  const hit = (hook, name, args) => hooksFor(H({ before: { run: 'x', ...hook } }).before, name, args, cwd).length === 1;
  assert.ok(hit({}, 'grep', { pattern: 'x' }));
  assert.ok(!hit({ tool: 'bash' }, 'read', { path: 'a' }));
  for (const c of ['npm publish', 'cd x && npm publish --tag y', 'ls; npm publish']) assert.ok(hit({ match: 'npm publish *' }, 'bash', { command: c }), c);
  assert.ok(!hit({ match: 'npm publish *' }, 'bash', { command: 'npm test' }));
  assert.ok(hit({ match: '*.py' }, 'edit', { path: 'src/a.py' }));
  assert.ok(hit({ match: `${cwd}/src/*` }, 'edit', { path: 'src/a.py' }));
  assert.ok(!hit({ match: ['*.js', '*.ts'] }, 'edit', { path: 'src/a.py' }));
  assert.ok(hit({ match: 'srv:*' }, 'mcp_call', { server: 'srv', tool: 't' }));
});

test('hooks: before, exit 0 lets through, everything else refuses', async () => {
  const cwd = tmp();
  const ask = (hook, name = 'bash', args = { command: 'echo "a b"' }) => beforeTool(H({ before: hook }), name, args, { cwd });
  assert.equal(await ask('exit 0'), '');
  assert.equal(await ask('echo not today; exit 1'), 'not today');
  assert.match(await ask('exit 2'), /^exit 2: exit 2/);
  assert.match(await ask('no-such-program'), /not found/);
  assert.match(await ask({ run: 'sleep 9', timeout: 0.2 }), /did not finish/);
  assert.equal(await ask('[ "$COMMAND" = "echo \\"a b\\"" ] && [ "$LACLI_TOOL$LACLI_HOOK" = bashbefore ]'), '', 'the environment');
  assert.equal(await ask(`[ "$FILE" = "${cwd}/a" ] && grep -q '"path":"a"'`, 'read', { path: 'a' }), '', 'and the input');
  assert.equal(await ask('exit 0', 'bash', { command: 'x'.repeat(300_000) }), '', 'a long command that nobody reads');
});

test('hooks: a refused call does not run, and the model hears why', async (t) => {
  const app = await makeApp(t, [{ bash: { command: 'touch no' } }, { bash: { command: 'touch yes' } }, { text: 'ok' }], { hooks: H({ before: { tool: 'bash', match: 'touch no', run: 'echo "ask Ann first"; exit 1' } }) });
  app.cwd = tmp();
  await app.onSubmit('go');
  assert.match(results(app)[0], /^Not run: a hook[\s\S]*ask Ann first/);
  assert.deepEqual(['no', 'yes'].map((f) => existsSync(join(app.cwd, f))), [false, true]);
  assert.ok(app.shown.some((s) => /refused by a hook: ask Ann/.test(s)));
});

test('hooks: after, a formatter belongs to the change and to /undo', async (t) => {
  const hooks = H({ after: { tool: ['write', 'edit'], match: '*.txt', run: 'sed -i s/a/b/ "$FILE"; echo noise' } });
  const app = await makeApp(t, [write('x.txt', 'a\n'), write('x.md', 'a\n'), { text: 'ok' }], { hooks });
  app.cwd = tmp();
  app.undo = new Undo();
  writeFileSync(join(app.cwd, 'x.txt'), 'old\n');
  await app.onSubmit('go');
  assert.equal(readFileSync(join(app.cwd, 'x.txt'), 'utf8'), 'b\n');
  assert.match(results(app)[0], /changed this file after your change/);
  assert.ok(!/noise|hook/.test(results(app)[0].split('[A hook')[0]) && !/hook/.test(results(app)[1]));
  app.undo.back();
  assert.equal(readFileSync(join(app.cwd, 'x.txt'), 'utf8'), 'old\n');
});

test('hooks: after, a failure is told; what does not count', async () => {
  const cwd = tmp();
  const hooks = H({ after: 'echo "line 3: bad"; exit 1' });
  const run = (name, args, out = 'fine') => afterTool(hooks, name, args, out, { cwd });
  assert.match((await run('bash', { command: 'make' })).text, /failed, exit 1[\s\S]*line 3: bad/);
  assert.equal((await run('bash', { command: 'make', background: true })).text, '');
  assert.equal((await run('edit', { path: 'x' }, 'Error: old_string not found')).text, '');
  const out = await afterTool(H({ after: { run: 'grep -q \'"output":"fine"\'' } }), 'bash', { command: 'x' }, 'fine', { cwd });
  assert.deepEqual(out, { text: '', lines: [] });
});

test('hooks: done, once, with the state; it may leave something running', async (t) => {
  const log = join(tmp(), 'log');
  const hooks = H({ done: [`echo "$LACLI_STATE" >> ${log}`, 'exit 3'] });
  const app = await makeApp(t, [{ bash: { command: 'true' } }, { text: 'ok' }], { hooks });
  app.cwd = tmp();
  await app.onSubmit('go');
  await app.hooksBusy;
  assert.equal(readFileSync(log, 'utf8'), 'done\n');
  assert.ok(app.shown.some((s) => /hook failed \(exit 3\)/.test(s)));
  const hang = await makeApp(t, ['hang'], { hooks });
  const going = hang.onSubmit('go');
  await until(() => hang.requests.length, 'the request');
  hang.abort.abort();
  await going;
  await hang.hooksBusy;
  assert.equal(readFileSync(log, 'utf8'), 'done\nstopped\n');
  const began = Date.now();
  assert.deepEqual(await whenDone(H({ done: 'sleep 5 & echo x' }), 'done', '', { cwd: tmp() }), []);
  assert.ok(Date.now() - began < 3000);
});

test('hooks: Esc ends one that is running', async (t) => {
  const app = await makeApp(t, [{ bash: { command: 'touch f' } }, { text: 'no' }], { hooks: H({ before: 'sleep 20' }) });
  app.cwd = tmp();
  const going = app.onSubmit('go');
  await until(() => app.requests.length, 'the request');
  await sleep(300);
  app.abort.abort();
  await going;
  assert.deepEqual(results(app), ['Interrupted by the user.']);
  assert.ok(!existsSync(join(app.cwd, 'f')));
});

test('hooks: -p waits for them, and does not start with a broken one', async (t) => {
  const go = async (setting) => {
    const { hooks, errors } = readHooks(setting);
    const app = await makeApp(t, [{ text: 'ok' }], { hooks, hookErrors: errors });
    app.renderer = new PlainRenderer({ out: { write() {} }, err: { write() {} } });
    app.loadSession = async () => {};
    return { code: await runHeadless(app, 'go'), asked: app.requests.length };
  };
  const file = join(tmp(), 'f');
  assert.deepEqual(await go({ done: `sleep 0.3; touch ${file}` }), { code: 0, asked: 1 });
  assert.ok(existsSync(file));
  assert.deepEqual(await go({ before: [{ run: 'x', tool: 'Bash' }] }), { code: 1, asked: 0 });
});
