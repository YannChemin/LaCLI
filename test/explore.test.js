import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { explore, refusal, sideBySide } from '../src/explore.js';
import { Policy, expandPermissions } from '../src/policy.js';
import { makeApp, sleep, tmp, until } from './fake.js';

/** A model server that answers by what it is asked: reply(body, nth request with this task). */
async function server(t, reply) {
  const requests = [];
  const seen = new Map();
  const s = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', async () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const key = body.messages.find((m) => m.role === 'user').content.split('\n')[0];
      const n = (seen.get(key) || 0) + 1;
      seen.set(key, n);
      const r = await reply(body, n, key);
      if (r === 'hang') return;
      if (r.status) { res.writeHead(r.status); res.end(r.error); return; }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (r.text) send({ choices: [{ delta: { content: r.text } }] });
      (r.calls || []).forEach(([name, args], index) => send({ choices: [{ delta: { tool_calls: [{ index, id: `c${n}_${index}`, function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } }] } }] }));
      send({ choices: [{ delta: {}, finish_reason: r.stop || 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((r) => { s.listen(0, '127.0.0.1', r); });
  t.after(() => { s.closeAllConnections(); s.close(); });
  const cfg = { provider: 'p', providerDef: { kind: 'openai', baseURL: `http://127.0.0.1:${s.address().port}` }, modelId: 'm', retryBaseMs: 5, maxRetries: 2, cacheKey: 'key' };
  return { requests, cfg };
}
const isHelper = (body) => body.messages[0].content.startsWith('You are a search helper');
const results = (body) => body.messages.filter((m) => m.role === 'tool').map((m) => m.content);

test('explore: only the report reaches the conversation', async (t) => {
  const cwd = tmp();
  writeFileSync(join(cwd, 'a.js'), 'const SECRET = 1;\n');
  const s = await server(t, (body, n) => {
    if (isHelper(body)) return n === 1 ? { text: 'looking', calls: [['grep', { pattern: 'SECRET' }], ['bash', { command: 'sed -n 1p a.js' }]] } : { text: '<think>hm</think>It is in a.js:1' };
    return n === 1 ? { calls: [['explore', { task: 'Where is it?' }]] } : { text: 'done' };
  });
  const app = await makeApp(t, [], s.cfg);
  app.cwd = cwd;
  await app.onSubmit('find it');
  assert.deepEqual(app.messages.map((m) => m.content), ['find it', null, 'It is in a.js:1', 'done']);
  const helper = s.requests.filter(isHelper);
  assert.deepEqual(results(helper[1]), ['a.js:1: const SECRET = 1;', 'const SECRET = 1;\n']);
  assert.deepEqual(helper[0].tools.map((d) => d.function.name), ['read', 'bash', 'glob', 'grep', 'mcp_servers', 'mcp_tools', 'mcp_call']);
  assert.ok(!JSON.stringify(helper[0]).includes('find it'), 'it knows nothing of the conversation');
  assert.deepEqual([app.usage.prompt, app.usage.completion], [400, 40], 'what it costs is counted');
  assert.equal(app.ctx.reported, 100);
  assert.ok(!readdirSync(tmpdir()).some((f) => f.startsWith('lacli-explore-') && existsSync(join(tmpdir(), f, 'job-1.log'))));
});

test('explore: whatever it tries, it changes nothing', async (t) => {
  const cwd = tmp();
  writeFileSync(join(cwd, 'a.txt'), 'a');
  const tries = [
    ['write', { path: 'a.txt', content: 'x' }], ['edit', { path: 'a.txt', old_string: 'a', new_string: 'x' }], ['explore', { task: 'x' }], ['job_kill', { job: 1 }],
    ...['echo x > a.txt', 'rm a.txt', 'sed -i s/a/x/ a.txt', 'cat a.txt | tee b.txt', 'find . -delete', 'ls; touch b.txt', 'git commit -am x', 'echo $(touch b.txt)', 'python3 -c "open(\'b.txt\',\'w\')"', 'make', 'npm test', 'bash -c "rm a.txt"']
      .map((command) => ['bash', { command }]),
    ['mcp_call', { server: 'other', tool: 'do' }], ['mcp_call', { server: 'xerj', tool: 'xerj_memory_store' }], ['bash', {}], ['grep', '{"pattern'],
  ];
  // Rules that open everything must not open this.
  const rules = expandPermissions({ '*': 'allow', bash: 'allow', write: 'allow', edit: 'allow' });
  const s = await server(t, (body, n) => (n === 1 ? { calls: tries } : { text: 'nothing worked' }));
  const res = await explore(s.cfg, 'try', { cwd, rules });
  const out = results(s.requests[1]);
  assert.equal(out.length, tries.length);
  out.forEach((r, i) => assert.match(r, /^(Not run|Error: invalid JSON)/, JSON.stringify(tries[i])));
  assert.deepEqual(readdirSync(cwd), ['a.txt']);
  assert.equal(readFileSync(join(cwd, 'a.txt'), 'utf8'), 'a');
  assert.ok(res.calls.every((c) => c.startsWith('⊘') || c.startsWith('grep')));
});

test('explore: what the user closed is closed to it as well', () => {
  const rules = expandPermissions({ read: { '*.env': 'deny', 'ask/*': 'ask' }, bash: { 'git log *': 'deny' } });
  const policy = new Policy({ mode: 'plan', rules, cwd: tmp(), interactive: false });
  assert.equal(refusal(policy, 'read', { path: 'a.js' }), '');
  assert.ok(refusal(policy, 'read', { path: 'prod.env' }));
  assert.ok(refusal(policy, 'read', { path: 'ask/x' }), 'nobody is there to be asked');
  assert.equal(refusal(policy, 'bash', { command: 'git status' }), '');
  assert.ok(refusal(policy, 'bash', { command: 'git log -3' }));
});

test('explore: independent questions run side by side, results in order', async (t) => {
  let now = 0;
  let most = 0;
  const s = await server(t, async (body, n, key) => {
    if (!isHelper(body)) return n === 1 ? { calls: ['one', 'two', 'three', 'four'].map((task) => ['explore', { task }]) } : { text: 'done' };
    now += 1; most = Math.max(most, now);
    await sleep(key === 'one' ? 150 : 60);
    now -= 1;
    return { text: `report ${key}` };
  });
  const app = await makeApp(t, [], s.cfg);
  app.cwd = tmp();
  await app.onSubmit('go');
  assert.deepEqual(app.messages.filter((m) => m.role === 'tool').map((m) => m.content), ['report one', 'report two', 'report three', 'report four']);
  assert.equal(most, 3);
  const order = [];
  await Promise.allSettled(sideBySide([1, 2, 3].map((i) => async () => { order.push(i); if (i === 1) throw new Error('x'); }), 1));
  assert.deepEqual(order, [1, 2, 3], 'one that fails does not hold up the rest');
});

test('explore: it ends: steps, cut and empty replies, a dead server', async (t) => {
  const run = async (reply, more = {}) => {
    const s = await server(t, reply);
    return { ...await explore(s.cfg, 'q', { cwd: tmp(), ...more }), requests: s.requests };
  };
  const long = await run((body) => (/used all your steps/.test(JSON.stringify(body.messages.at(-1))) ? { text: 'so far' } : { calls: [['glob', { pattern: '*' }]] }));
  assert.deepEqual([long.report, long.steps, long.failed], ['so far', 31, '']);
  const stubborn = await run(() => ({ calls: [['glob', { pattern: '*' }]] }));
  assert.match(stubborn.report, /^Error: the helper did not finish/);
  assert.equal(stubborn.calls.length, 30);
  const empty = await run((_, n) => (n === 1 ? {} : { text: 'here' }));
  assert.equal(empty.report, 'here');
  const cut = await run(() => ({ text: 'half a rep', stop: 'length' }));
  assert.match(cut.report, /did not finish: its report was cut off.*\n.*half a rep/);
  const busy = await run((_, n) => (n < 3 ? { status: 503, error: 'busy' } : { text: 'ok' }));
  assert.equal(busy.report, 'ok');
  const dead = await run(() => ({ status: 503, error: 'busy' }));
  assert.match(dead.report, /^Error: .*busy/);
  assert.equal(dead.requests.length, 3);
});

test('explore: a full window makes it forget old output, then report', async (t) => {
  const cwd = tmp();
  writeFileSync(join(cwd, 'big.txt'), 'word '.repeat(3800));
  const s = await server(t, (body, n) => (/no room for more/.test(JSON.stringify(body.messages)) || n > 20 ? { text: `after ${n}` } : { calls: [['read', { path: 'big.txt', limit: n }]] }));
  const res = await explore(s.cfg, 'q', { cwd, window: 24_000 });
  assert.equal(res.failed, '');
  assert.ok(s.requests.some((r) => results(r).some((c) => c.startsWith('[old tool output removed'))));
  assert.ok(s.requests.every((r) => JSON.stringify(r.messages).length / 4 < 24_000));
  const o = await server(t, (body, n) => (n === 1 ? { calls: [['read', { path: 'big.txt' }]] } : n === 2 ? { status: 400, error: "This model's maximum context length is 4000 tokens" } : { text: 'ok' }));
  assert.equal((await explore(o.cfg, 'q', { cwd })).report, 'ok');
});

test('explore: Esc stops it, and the conversation stays valid', async (t) => {
  const s = await server(t, (body, n) => (isHelper(body) ? 'hang' : n === 1 ? { calls: [['explore', { task: 'a' }], ['explore', { task: 'b' }]] } : { text: 'x' }));
  const app = await makeApp(t, [], s.cfg);
  app.cwd = tmp();
  const done = app.onSubmit('go');
  await until(() => s.requests.filter(isHelper).length === 2, 'both helpers');
  app.abort.abort();
  await done;
  await until(app.idle, 'the end');
  assert.deepEqual(app.messages.filter((m) => m.role === 'tool').map((m) => m.content), ['Interrupted by the user.', 'Interrupted by the user.']);
});

test('explore: offered in plan mode, hidden by the setting, other model on request', async (t) => {
  const s = await server(t, () => ({ text: 'x' }));
  const app = await makeApp(t, [], s.cfg);
  const has = () => app.requestFrame().tools.some((d) => d.name === 'explore');
  assert.ok(has());
  app.policy.setMode('plan');
  assert.ok(has());
  app.cfg.explore = false;
  assert.ok(!has());
  await explore({ ...s.cfg, exploreModel: 'small' }, 'q', { cwd: tmp() });
  await explore(s.cfg, 'q', { cwd: tmp() });
  assert.deepEqual(s.requests.map((r) => r.model), ['small', 'm']);
});

test('explore: a hook that refuses holds for the helper too', async (t) => {
  const cwd = tmp();
  writeFileSync(join(cwd, 'a.js'), 'x');
  const s = await server(t, (body, n) => (n === 1 ? { calls: [['read', { path: 'a.js' }], ['glob', { pattern: '*' }]] } : { text: 'ok' }));
  await explore(s.cfg, 'q', { cwd, before: async (name) => (name === 'read' ? 'no' : '') });
  assert.deepEqual(results(s.requests[1]), ['Not run: a hook of the user refuses it.', 'a.js']);
});
