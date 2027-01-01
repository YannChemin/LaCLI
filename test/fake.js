// A scripted model server and an App without a screen, shared by the tests.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { App } from '../src/app.js';
import { JobManager } from '../src/jobs.js';
import { Policy } from '../src/policy.js';
import { themeFor } from '../src/theme.js';

export const tmp = () => mkdtempSync(join(tmpdir(), 'lacli-test-'));
export const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
export async function until(check, what, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** A model server that plays `replies` in order and records the requests.
 *  A reply is { text, bash, raw, stop } or 'hang' or 'drop'. */
export async function fakeModel(t, replies) {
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

export async function makeApp(t, replies, cfg = {}) {
  const model = await fakeModel(t, replies);
  const app = Object.create(App.prototype);
  const shown = [];
  app.shown = shown;
  app.requests = model.requests;
  app.renderer = new Proxy({}, { get: (_, k) => (k === 'appendText' ? (s) => shown.push(s) : () => {}) });
  app.palette = themeFor('dark');
  app.cfg = {
    providerDef: { kind: 'openai', baseURL: model.baseURL }, modelId: 'test', autoCompact: false,
    maxSteps: 24, jobWakeLimit: 10, jobCheckins: false, jobCheckinMinutes: 5,
    maxRetries: 2, retryBaseMs: 5, maxRounds: 50, review: false, unattended: true, ...cfg,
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
export const lastContent = (req) => req.messages.at(-1).content;

