import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { App } from '../src/app.js';
import { JobManager, formatDuration, readLog } from '../src/jobs.js';
import { chatStream } from '../src/llm.js';
import { Policy, MODES } from '../src/policy.js';
import { themeFor } from '../src/theme.js';
import {
  checkTodo, lostLines, markItem, nextItem, parseTodo, progress, todoFileIn, TODO_FORMAT, TODO_TEMPLATE,
} from '../src/todo.js';
import { runTool } from '../src/tools.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'lacli-jobs-test-'));
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(check, what, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(20);
  }
}
const alive = (pid) => { try { process.kill(-pid, 0); return true; } catch { return false; } };

/** A model server that plays `replies` in order and records the requests.
 *  A reply is { text, bash, raw, stop } or 'hang' or 'drop'. */
async function fakeModel(t, replies) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      requests.push(JSON.parse(body));
      const r = replies.shift() ?? { text: 'nothing left to say' };
      if (r === 'hang') return;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (choice) => res.write(`data: ${JSON.stringify({ choices: [choice] })}\n\n`);
      if (r === 'drop') { send({ delta: { content: 'half a th' } }); setTimeout(() => res.destroy(), 30); return; }
      if (r.text) send({ delta: { content: r.text } });
      const args = r.raw ?? (r.bash && JSON.stringify(r.bash));
      if (args) send({ delta: { tool_calls: [{ index: 0, id: `c${requests.length}`, function: { name: r.tool || 'bash', arguments: args } }] } });
      send({ delta: {}, finish_reason: r.stop || (args ? 'tool_calls' : 'stop') });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { requests, baseURL: `http://127.0.0.1:${server.address().port}` };
}

async function makeApp(t, replies, cfg = {}) {
  const model = await fakeModel(t, replies);
  const app = Object.create(App.prototype);
  const shown = [];
  app.shown = shown;
  app.requests = model.requests;
  app.renderer = new Proxy({}, { get: (_, k) => (k === 'appendText' ? (s) => shown.push(s) : () => {}) });
  app.palette = themeFor('dark');
  app.cfg = {
    providerDef: { kind: 'openai', baseURL: model.baseURL }, modelId: 'test', autoCompact: false,
    maxSteps: 24, jobWakeLimit: 10, jobCheckins: false, jobCheckinMinutes: 5, ...cfg,
  };
  app.policy = new Policy({ mode: 'yolo', rules: [], cwd: tmpdir(), interactive: true });
  app.ctxKnown = {};
  app.ctx = { model: '', window: 0, reported: 0, reportedAt: 0, overhead: 0 };
  app.usage = { prompt: 0, completion: 0 };
  Object.assign(app, {
    cwd: tmpdir(), messages: [], transcriptLog: [], queuedInputs: [], notices: [], goal: '',
    jobEpoch: 0, autoWakes: 0, wakePaused: false, commandBusy: false, running: false, awaitingApproval: false,
  });
  app.updateStatus = () => {};
  app.refreshPrompt = () => {};
  app.saveSession = () => {};
  app.jobs = new JobManager({
    dir: tmp(), quietMs: cfg.quietMs, onEnd: (j) => app.onJobEnd(j), onQuiet: (j) => app.onJobQuiet(j),
  });
  t.after(() => Promise.all(app.jobs.running().map((j) => app.jobs.kill(j))));
  app.idle = () => !app.running;
  app.said = (re) => shown.some((s) => re.test(s));
  return app;
}
const lastContent = (req) => req.messages.at(-1).content;

// --- jobs and tools ---------------------------------------------------------

test('jobs: a slow command moves to the background and its result is kept', async () => {
  const ended = [];
  const jobs = new JobManager({ dir: tmp(), onEnd: (j) => ended.push(j) });
  const ctx = { cwd: tmpdir(), jobs };
  const out = await runTool('bash', JSON.stringify({ command: 'echo start; sleep 0.6; echo finished; exit 3', timeout_ms: 150 }), ctx);
  assert.match(out, /Still running after 0s.*background job 1/);
  assert.match(out, /start/);
  assert.equal(ended.length, 0);
  await until(() => ended.length, 'the end of the job');
  assert.match(await runTool('job_output', '{"job":1}', ctx), /finished: exit 3[\s\S]*start\nfinished/);
});

test('jobs: quick commands leave no job, and report how they failed', async () => {
  const jobs = new JobManager({ dir: tmp(), onEnd: () => assert.fail('no job, no news') });
  const run = (command) => runTool('bash', JSON.stringify({ command }), { cwd: tmpdir(), jobs });
  const [ok, bad, killed] = await Promise.all([run('echo hi'), run('echo no >&2; exit 4'), run('kill -9 $$')]);
  assert.equal(ok, '$ echo hi\nhi\n');
  assert.match(bad, /exit 4\nno/);
  assert.match(killed, /killed by SIGKILL/);
  assert.equal(jobs.list().length, 0);
  assert.deepEqual(readdirSync(jobs.dir), [], 'their logs are removed');
});

test('jobs: a process left behind with & is followed to its end', async () => {
  const ended = [];
  const jobs = new JobManager({ dir: tmp(), onEnd: (j) => ended.push(j) });
  const t0 = Date.now();
  const out = await runTool('bash', JSON.stringify({ command: '(sleep 1; echo late) & echo launched' }), { cwd: tmpdir(), jobs });
  assert.ok(Date.now() - t0 < 900, 'returns when the shell does');
  assert.match(out, /background job 1[\s\S]*launched/);
  await until(() => ended.length, 'the left-behind process');
  assert.match(readLog(ended[0].log).text, /late/);
});

test('jobs: kill and Esc stop the whole tree; a result read once is not news', async () => {
  const jobs = new JobManager({ dir: tmp(), onEnd: () => assert.fail('already reported') });
  const ctx = { cwd: tmpdir(), jobs };
  await runTool('bash', JSON.stringify({ command: 'sleep 50 & sleep 50', background: true }), ctx);
  const { pid } = jobs.get(1);
  assert.match(await runTool('job_kill', '{"job":1}', ctx), /stopped by the agent/);
  await until(() => !alive(pid), 'the group to die');

  await runTool('bash', JSON.stringify({ command: 'sleep 0.3; echo ok', background: true }), ctx);
  assert.match(await runTool('job_wait', '{"job":2}', ctx), /exit 0[\s\S]*ok/);

  const abort = new AbortController();
  setTimeout(() => abort.abort(), 100);
  const out = await runTool('bash', JSON.stringify({ command: 'sleep 50' }), { ...ctx, signal: abort.signal });
  assert.match(out, /Interrupted by the user/);
  assert.equal(jobs.active.size, 0);
});

test('jobs: long logs keep both ends, old logs are pruned, durations read well', () => {
  const root = tmp();
  const file = join(root, 'big');
  writeFileSync(file, `BEGIN${'x'.repeat(50_000)}END`);
  const { text, omitted } = readLog(file, 1000);
  assert.ok(text.startsWith('BEGIN') && text.endsWith('END') && omitted > 0);
  for (const s of ['old', 'new']) { mkdirSync(join(root, s)); writeFileSync(join(root, s, 'job-1.log'), ''); }
  utimesSync(join(root, 'old', 'job-1.log'), 1, 1);
  JobManager.prune(root);
  assert.equal(existsSync(join(root, 'old')), false);
  assert.equal(existsSync(join(root, 'new', 'job-1.log')), true);
  assert.deepEqual([5e3, 252e3, 7500e3].map(formatDuration), ['5s', '4m12s', '2h05m']);
});

test('jobs: MetaMonitor gets one slot per background job', async () => {
  const slotDir = tmp();
  const jobs = new JobManager({ dir: tmp(), slotDir });
  const job = jobs.toBackground(jobs.start('echo 42%; sleep 1.3'));
  const slot = () => JSON.parse(readFileSync(join(slotDir, readdirSync(slotDir).find((f) => f.startsWith('lacli-'))), 'utf8'));
  await until(() => slot().percent === 42, 'the percentage');
  assert.equal(slot().state, 'running');
  await jobs.wait(job, 5000);
  assert.deepEqual([slot().state, slot().percent], ['done', 100]);
});

test('jobs: the job tools never ask outside `ask` mode', () => {
  for (const { name } of MODES) {
    const p = new Policy({ mode: name, rules: [], cwd: tmpdir(), interactive: true });
    assert.equal(p.decide('job_wait', { job: 1 }).effect, name === 'ask' ? 'ask' : 'allow', name);
  }
});

// --- waking the agent -------------------------------------------------------

test('wake: an idle agent resumes by itself when its job ends', async (t) => {
  const app = await makeApp(t, [
    { bash: { command: 'sleep 0.5; echo RESULT-7', background: true } },
    { text: 'Waiting for the build.' },
    { text: 'The build gave 7.' },
  ]);
  await app.onSubmit('build it');
  assert.equal(app.requests.length, 2, 'the turn ended while the job ran');
  await until(() => app.requests.length === 3 && app.idle(), 'the wake-up');
  const note = lastContent(app.requests[2]);
  for (const re of [/Automatic message/, /Job 1 finished: exit 0/, /RESULT-7/, /request: build it/]) assert.match(note, re);
  assert.equal(app.messages.at(-1).content, 'The build gave 7.');
});

test('wake: news during a turn joins the tool result, in valid role order', async (t) => {
  const app = await makeApp(t, [
    { bash: { command: 'echo EARLY', background: true } },
    { bash: { command: 'sleep 0.4' } },
    { text: 'done' },
  ]);
  await app.onSubmit('go');
  assert.equal(app.requests.length, 3);
  const last = app.requests[2].messages.at(-1);
  assert.equal(last.role, 'tool');
  assert.match(last.content, /Job 1 finished[\s\S]*EARLY/);
  await sleep(50);
  assert.equal(app.requests.length, 3, 'told once only');
});

test('wake: held back after Esc, over the limit and after /clear', async (t) => {
  const bg = { bash: { command: 'sleep 0.4; echo LATE', background: true } };
  const [esc, limit, clear] = await Promise.all([
    makeApp(t, [bg, 'hang', { text: 'ok' }]),
    makeApp(t, [bg, { text: 'waiting' }], { jobWakeLimit: 0 }),
    makeApp(t, [bg, { text: 'waiting' }]),
  ]);
  const turn = esc.onSubmit('go');
  await until(() => esc.requests.length === 2, 'the second request');
  esc.abort.abort();
  await turn;
  await limit.onSubmit('go');
  await clear.onSubmit('go');
  clear.cmdClear();
  await until(() => [esc, limit, clear].every((a) => a.jobs.get(1).ended), 'the jobs');
  await sleep(100);
  assert.deepEqual([esc, limit, clear].map((a) => a.requests.length), [2, 2, 2]);
  assert.ok(esc.said(/you interrupted the agent/) && limit.said(/automatic turns/));
  await esc.onSubmit('what happened?');
  assert.match(lastContent(esc.requests[2]), /what happened\?[\s\S]*LATE/, 'delivered with the next message');
});

test('check-in: off by default; when on, a silent job wakes the agent once', async (t) => {
  const script = () => [
    { bash: { command: 'echo hello; sleep 4', background: true } }, { text: 'waiting' }, { text: 'looks fine' },
  ];
  const [off, on] = await Promise.all([
    makeApp(t, script(), { quietMs: 500 }), makeApp(t, script(), { quietMs: 500, jobCheckins: true }),
  ]);
  await Promise.all([off.onSubmit('go'), on.onSubmit('go')]);
  await until(() => on.requests.length === 3, 'the check-in');
  assert.match(lastContent(on.requests[2]), /still running but has printed nothing/);
  await sleep(1200);
  assert.equal(on.requests.length, 3, 'once per job');
  assert.equal(off.requests.length, 2);
});

// --- honest endings ---------------------------------------------------------

test('endings: truncated, empty and cut-off tool replies are followed up', async (t) => {
  const app = await makeApp(t, [
    { text: 'first half', stop: 'length' },
    {},
    { raw: '{"command":"echo half', stop: 'length' },
    { text: 'finished' },
  ], { maxSteps: 24 });
  await app.onSubmit('go');
  // Two follow-ups in a row are the limit, so the third one stops, and says so.
  assert.equal(app.requests.length, 3);
  assert.match(lastContent(app.requests[1]), /Continue exactly where it stopped/);
  assert.match(lastContent(app.requests[2]), /last reply was empty/);
  assert.ok(app.said(/stopped: the reply was cut off/));
  assert.ok(!app.messages.some((m) => m.tool_calls), 'half a command is never kept or run');
});

test('endings: stalls and dropped connections are retried, the step limit is announced', async (t) => {
  const [stall, steps] = await Promise.all([
    makeApp(t, ['hang', 'drop', { text: 'back again' }], { stallMs: 200 }),
    makeApp(t, [{ bash: { command: 'true' } }, { bash: { command: 'true' } }, { text: 'x' }], { maxSteps: 2 }),
  ]);
  await Promise.all([stall.onSubmit('go'), steps.onSubmit('go')]);
  assert.equal(stall.messages.at(-1).content, 'back again');
  assert.ok(stall.said(/trying again \(1\/2\)/) && stall.said(/trying again \(2\/2\)/));
  assert.equal(steps.requests.length, 2);
  assert.ok(steps.said(/paused after 2 steps/));
});

test('endings: an abort by the user is still an AbortError, not a stall', async (t) => {
  const { baseURL } = await fakeModel(t, ['hang']);
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 50);
  await assert.rejects(async () => {
    const cfg = { providerDef: { kind: 'openai', baseURL }, modelId: 'm', stallMs: 5000 };
    for await (const _ of chatStream(cfg, { messages: [], signal: ctrl.signal }));
  }, { name: 'AbortError' });
});

test('repair: Esc between two tool calls leaves every call answered', () => {
  const app = Object.create(App.prototype);
  app.messages = [
    { role: 'assistant', tool_calls: [{ id: 'a' }, { id: 'b' }] },
    { role: 'tool', tool_call_id: 'a', content: 'x' },
  ];
  app.repairToolCalls();
  assert.deepEqual(app.messages.slice(1).map((m) => m.tool_call_id), ['a', 'b']);
});

// --- TODO runs --------------------------------------------------------------

const TODO = `# TODO

Intro text.

- [ ] T1: First
  - Goal: one
  - Done when: checked

  More about T1.
- [ ] T2: Second
  - Goal: two
  - Done when: checked
  - After: T1

## Notes

- plain bullet
`;
const status = (args) => ({ tool: 'task_status', raw: JSON.stringify(args) });
async function todoApp(t, replies, cfg) {
  const app = await makeApp(t, replies, { maxSteps: 2, ...cfg });
  app.cwd = tmp();
  app.backupDir = tmp();
  app.file = join(app.cwd, 'TODO.md');
  writeFileSync(app.file, TODO);
  return app;
}

test('todo: the format parses, checks and points at the next item', () => {
  const items = parseTodo(TODO);
  assert.deepEqual(items.map((i) => [i.id, i.state]), [['T1', 'open'], ['T2', 'open']]);
  assert.deepEqual(checkTodo(TODO), []);
  assert.deepEqual(checkTodo(TODO_TEMPLATE), []);
  assert.deepEqual(checkTodo(''), []);
  assert.deepEqual(checkTodo(TODO_FORMAT).filter((p) => !/After names/.test(p)), []);
  assert.equal(nextItem(items).id, 'T1');
  assert.equal(nextItem(parseTodo(TODO.replace('[ ] T1', '[?] T1'))), null, 'T2 waits for T1');
  assert.equal(nextItem(parseTodo('- [?] T1: a\n  - Decision: B')).id, 'T1', 'answered in the file');
  assert.deepEqual(progress(parseTodo('- [x] T1: a\n- [-] T2: b\n- [ ] T3: c')), { done: 1, total: 2 });
  const bad = checkTodo('- [ ] a\n* [ ] T5: b\n- [ ] T1: c\n  - [ ] T6: nested\n- [x] T1: d\n- [?] T2: e\n  - After: T9');
  for (const re of [/line 1:/, /line 2:/, /line 4:/, /used twice/, /no "Question"/, /T9/, /no "Done when"/]) assert.match(bad.join('\n'), re);
  assert.match(checkTodo('# TODO\n\nJust prose.')[0], /no items/);
  assert.equal(parseTodo('```\n- [ ] T1: example\n```').length, 0, 'code blocks are not items');
});

test('todo: marking an item changes that item only, CRLF included', () => {
  const file = join(tmp(), 'TODO.md');
  for (const eol of ['\n', '\r\n']) {
    writeFileSync(file, TODO.replaceAll('\n', eol));
    assert.equal(markItem(file, 'T1', 'done', { Result: 'fine\nreally' }), true);
    const want = TODO.replace('[ ] T1', '[x] T1').replace('  More about T1.\n', '  More about T1.\n  - Result: fine really\n');
    assert.equal(readFileSync(file, 'utf8'), want.replaceAll('\n', eol));
    markItem(file, 'T1', 'done', { Result: 'again' });
    assert.equal(readFileSync(file, 'utf8').match(/Result:/g).length, 1, 'a field is replaced, not repeated');
  }
  assert.equal(markItem(file, 'T7', 'done'), false);
});

test('todo: a file named in a message is found only when it exists', () => {
  const dir = tmp();
  assert.equal(todoFileIn('create a TODO.md', dir), null);
  writeFileSync(join(dir, 'TODO.md'), '');
  for (const s of ['do T3 of TODO.md', 'see `todo.md`, please', './TODO.md']) assert.equal(todoFileIn(s, dir), join(dir, 'TODO.md'), s);
  for (const s of ['my todo list', 'TODO.mdx', 'sub/TODO.md']) assert.equal(todoFileIn(s, dir), null, s);
});

test('todo run: passes the step limit, pushes on, and stops for a decision', async (t) => {
  const work = { bash: { command: 'true' } };
  const app = await todoApp(t, [
    work, work, { text: 'I will do that next.' }, work,
    status({ status: 'step_done', item: 'T1', summary: 'built' }), work,
    status({ status: 'needs_decision', item: 'T2', question: 'Tiles or bands?', options: ['tiles', 'bands'] }),
    work, status({ status: 'step_done', item: 'T2', summary: 'tiles' }), status({ status: 'finished' }),
    { text: 'normal again' },
  ]);
  await app.onSubmit('work through TODO.md');
  assert.equal(app.requests.length, 7, 'beyond maxSteps, and stopped at the question');
  const [first] = app.requests;
  assert.ok(first.tools.some((x) => x.function.name === 'task_status'));
  assert.match(first.messages[0].content, /TODO run is active[\s\S]*TODO\.md format/);
  assert.match(lastContent(app.requests[3]), /still active/, 'a bare reply is sent back to work');
  assert.match(lastContent(app.requests[5]), /T1 is updated[\s\S]*Next item[\s\S]*T2: Second/);
  assert.ok(app.said(/decision needed for T2: Tiles or bands/));
  assert.match(readFileSync(app.file, 'utf8'), /\[x\] T1[\s\S]*Result: built[\s\S]*\[\?\] T2[\s\S]*Options: A\) tiles B\) bands/);

  await app.onSubmit('tiles');
  assert.equal(app.requests.length, 10);
  assert.match(readFileSync(app.file, 'utf8'), /\[x\] T2/);
  assert.equal(app.todo, null);
  await app.onSubmit('thanks');
  assert.ok(!app.requests[10].tools.some((x) => x.function.name === 'task_status'), 'the tool is gone after the run');
});

test('todo run: a model that only talks is stopped, and Esc ends the run', async (t) => {
  const chat = { text: 'thinking about it' };
  const [talker, esc] = await Promise.all([
    todoApp(t, [chat, chat, chat, chat]), todoApp(t, ['hang']),
  ]);
  await talker.onSubmit('do TODO.md');
  assert.equal(talker.requests.length, 3);
  assert.ok(talker.said(/without any work/) && !talker.todo);
  const run = esc.onSubmit('do TODO.md');
  await until(() => esc.requests.length === 1, 'the request');
  esc.abort.abort();
  await run;
  assert.equal(esc.todo, null);
});

test('todo run: typed messages join the next step; jobs wake it without limit', async (t) => {
  const app = await todoApp(t, [
    { bash: { command: 'sleep 0.5; echo BUILT', background: true } },
    status({ status: 'waiting_for_job' }),
    status({ status: 'finished' }),
  ], { jobWakeLimit: 0 });
  app.queuedInputs = ['use metres'];
  await app.onSubmit('do TODO.md');
  assert.match(lastContent(app.requests[0]), /use metres/);
  assert.equal(app.requests.length, 2, 'waiting for the job');
  await until(() => app.requests.length === 3 && app.idle(), 'the wake-up');
  assert.match(lastContent(app.requests[2]), /BUILT/);
  assert.equal(app.todo, null);
});

test('todo run: plan mode never writes the file', async (t) => {
  const app = await todoApp(t, [status({ status: 'step_done', item: 'T1', summary: 'x' }), status({ status: 'finished' })]);
  app.policy = new Policy({ mode: 'plan', rules: [], cwd: app.cwd, interactive: true });
  await app.onSubmit('look at TODO.md');
  assert.equal(readFileSync(app.file, 'utf8'), TODO);
});

// --- conversion to the format -----------------------------------------------

const OLD = '# Plans\n\n* [ ] import the tiles quickly\n* [x] export worked in March\n\nRemember the projection offset.\n';
const NEW = `# TODO

- [ ] T1: import the tiles quickly
  - Goal: import the tiles quickly
  - Done when: to be defined
- [x] T2: export worked in March

Remember the projection offset.
`;
const write = (content) => ({ tool: 'write', raw: JSON.stringify({ path: 'TODO.md', content }) });
const finished = status({ status: 'finished' });
async function oldApp(t, replies) {
  const app = await todoApp(t, replies);
  writeFileSync(app.file, OLD);
  app.messages = [{ role: 'user', content: 'before' }];
  return app;
}

test('convert: mistakes go back to the model, then the original request runs', async (t) => {
  assert.deepEqual(lostLines(OLD, NEW).map((l) => l.trim()), ['# Plans']);
  const good = NEW.replace('# TODO', '# TODO\n\n## Plans');
  const app = await oldApp(t, [
    write(good.replace('T1: ', '').replace('Remember the projection offset.', '')), finished, write(good), finished,
    finished,
  ]);
  await app.onSubmit('do T1 of TODO.md');
  const answer = lastContent(app.requests[2]);
  assert.match(answer, /Not finished yet[\s\S]*line 5:[\s\S]*Remember the projection offset/);
  assert.equal(readFileSync(app.file, 'utf8'), good);
  assert.deepEqual(app.requests[4].messages.slice(1).map((m) => m.content), ['before', 'do T1 of TODO.md'],
    'the conversion stays out of the conversation');
});

test('convert: a failure restores the file and falls back to an ordinary request', async (t) => {
  const junk = write('# TODO\n');
  const answer = { text: 'answered without a run' };
  const [bad, dead] = await Promise.all([
    oldApp(t, [junk, finished, junk, finished, junk, finished, junk, finished, answer, answer]),
    oldApp(t, [junk, 'drop', 'drop', 'drop', answer]),
  ]);
  await Promise.all([bad.onSubmit('do TODO.md'), dead.onSubmit('do TODO.md')]);
  for (const app of [bad, dead]) {
    assert.equal(readFileSync(app.file, 'utf8'), OLD);
    assert.ok(app.said(/conversion failed.*back to its original text/));
    assert.deepEqual(app.messages.map((m) => m.content), ['before', 'do TODO.md', answer.text]);
    assert.ok(!app.requests.at(-1).tools.some((x) => x.function.name === 'task_status'), 'no run');
    assert.ok(!app.todo && !app.converting);
  }
  assert.equal(bad.requests.length, 9, 'three corrections, no more');
  await bad.onSubmit('and TODO.md again');
  assert.equal(bad.requests.length, 10, 'the same text is not tried twice');
  assert.ok(bad.said(/could not be converted before/));
  assert.equal(existsSync(join(dead.backupDir, 'failed')), false, 'a lost connection is not held against the file');
});

test('convert: Esc restores the file and sends nothing', async (t) => {
  const app = await oldApp(t, [write('half'), 'hang']);
  const turn = app.onSubmit('do TODO.md');
  await until(() => app.requests.length === 2, 'the request');
  app.abort.abort();
  await turn;
  assert.equal(readFileSync(app.file, 'utf8'), OLD);
  assert.deepEqual(app.messages.map((m) => m.content), ['before']);
  assert.equal(app.requests.length, 2);
  assert.ok(app.said(/conversion stopped/) && !app.todo && !app.converting);
});

test('convert: never in plan mode, and never for a file that follows the format', async (t) => {
  const [plan, fine] = await Promise.all([oldApp(t, [{ text: 'here is what it says' }]), todoApp(t, [])]);
  plan.policy = new Policy({ mode: 'plan', rules: [], cwd: plan.cwd, interactive: true });
  await plan.onSubmit('explain TODO.md');
  assert.equal(plan.requests.length, 1, 'answered as an ordinary question');
  assert.equal(readFileSync(plan.file, 'utf8'), OLD);
  assert.equal(await fine.convertTodo(fine.file), 'ready');
  assert.equal(fine.requests.length, 0);
});
