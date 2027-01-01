import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

import { Config, PROVIDERS } from '../src/config.js';
import { CLEARED, contextWindowFor, estimateTokens } from '../src/context.js';
import { chatStream, claudeLimits } from '../src/llm.js';
import { makeApp } from './fake.js';

async function server(t, handle) {
  const requests = [];
  const s = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ url: req.url, headers: req.headers, body });
      const send = (events) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
        res.end();
      };
      const fail = (message, status = 400) => { res.writeHead(status); res.end(JSON.stringify({ error: { message } })); };
      const json = (o) => { res.writeHead(200); res.end(JSON.stringify(o)); };
      handle({ req, body, send, fail, json, n: requests.length });
    });
  });
  await new Promise((r) => { s.listen(0, '127.0.0.1', r); });
  t.after(() => { s.closeAllConnections(); s.close(); });
  return { requests, baseURL: `http://127.0.0.1:${s.address().port}` };
}

// --- a strict Claude --------------------------------------------------------

const bare = (v) => JSON.parse(JSON.stringify(v, (k, x) => (k === 'cache_control' ? undefined : x)));
const sign = (body, upTo) => createHash('md5')
  .update(JSON.stringify(bare([body.model, body.system, body.tools, body.messages.slice(0, upTo)]))).digest('hex');
const marks = (v) => (JSON.stringify(v).match(/"cache_control"/g) || []).length;

/** What is wrong with a request, by the rules of the newer models. */
function problem(body) {
  if (marks(body) > 4) return 'too many cache_control blocks';
  for (const [i, m] of body.messages.entries()) {
    if (i && m.role === body.messages[i - 1].role) return 'tool results split over messages';
    for (const b of m.content) {
      if (b.type === 'text' && !b.text) return 'empty text block';
      if (b.type === 'thinking' && b.signature !== sign(body, i)) return 'Invalid `signature` in `thinking` block. The block is bound to a different conversation.';
    }
    if (m.role === 'assistant') {
      const calls = m.content.filter((b) => b.type === 'tool_use').map((b) => b.id);
      const results = (body.messages[i + 1]?.content || []).filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id);
      if (calls.join() !== results.join()) return 'tool_use without tool_result';
    }
  }
  return body.messages.at(-1).role === 'user' ? null : 'no prefill';
}

/** Plays replies of { text, calls: [command], stop }, each with a thinking block. */
function claude(replies, strict = true) {
  return ({ body, send, fail, n }) => {
    const wrong = strict && problem(body);
    if (wrong) { fail(wrong); return; }
    const r = replies.shift() || { text: 'end' };
    const blocks = [
      [{ type: 'thinking', thinking: '', signature: '' }, { type: 'signature_delta', signature: sign(body, body.messages.length) }],
      ...(r.text ? [[{ type: 'text', text: '' }, { type: 'text_delta', text: r.text }]] : []),
      ...(r.calls || []).map((c, i) => [{ type: 'tool_use', id: `t${n}_${i}`, name: 'bash', input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify({ command: c }) }]),
    ];
    send([
      { type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 80, cache_creation_input_tokens: 10 } } },
      ...blocks.flatMap(([start, delta], index) => [
        { type: 'content_block_start', index, content_block: start }, { type: 'content_block_delta', index, delta }, { type: 'content_block_stop', index }]),
      { type: 'message_delta', delta: { stop_reason: r.stop || (r.calls ? 'tool_use' : 'end_turn'), stop_details: r.details }, usage: { output_tokens: 7 } },
    ]);
  };
}

async function claudeApp(t, replies, cfg = {}) {
  const s = await server(t, claude(replies));
  const app = await makeApp(t, [], {
    provider: 'anthropic', providerDef: { kind: 'anthropic', baseURL: s.baseURL }, modelId: 'claude-opus-5-6', ...cfg,
  });
  app.requests = s.requests;
  return app;
}
const thoughts = (req) => req.body.messages.flatMap((m) => m.content).filter((b) => b.type === 'thinking').length;

test('claude: thinking goes back unchanged, side by side results together, the prompt is cached', async (t) => {
  const app = await claudeApp(t, [{ text: 'look', calls: ['echo a', 'echo b'] }, { calls: ['echo c'] }, { text: 'done' }, { text: 'again' }], { effort: 'high' });
  await app.onSubmit('go');
  await app.onSubmit('more');
  assert.equal(app.messages.at(-1).content, 'again');
  assert.equal(app.requests.length, 4, 'nothing was refused');
  assert.deepEqual(app.requests.map(thoughts), [0, 1, 2, 3]);
  const { body } = app.requests[2];
  assert.deepEqual([body.max_tokens, body.thinking, body.output_config], [128000, { type: 'adaptive' }, { effort: 'high' }]);
  assert.ok(body.system[0].cache_control && body.messages.at(-1).content.at(-1).cache_control);
  assert.equal(marks(body), 3);
  // The start of each request is the whole of the one before.
  for (let i = 1; i < 4; i++) {
    const [a, b] = [app.requests[i - 1].body, app.requests[i].body].map(bare);
    assert.deepEqual([b.system, b.tools, b.messages.slice(0, a.messages.length)], [a.system, a.tools, a.messages], `request ${i}`);
  }
  assert.deepEqual([app.usage.prompt, app.usage.cached, app.usage.completion], [400, 320, 28]);
});

test('claude: after the history is edited, old thinking stays out and new thinking goes on', async (t) => {
  const app = await claudeApp(t, [{ calls: ['echo a'] }, { calls: ['echo b'] }, { text: 'one' }, { calls: ['echo c'] }, { text: 'two' }, { text: 'three' }]);
  await app.onSubmit('go');
  app.messages.find((m) => m.role === 'tool').content = CLEARED;
  await app.onSubmit('on');
  assert.deepEqual(app.requests.map(thoughts), [0, 1, 2, 1, 2], 'what came before the edit is still valid');
  app.policy.setMode('plan'); // another system prompt and other tools
  await app.onSubmit('and on');
  assert.equal(thoughts(app.requests.at(-1)), 0);
  assert.equal(app.messages.at(-1).content, 'three');
  assert.ok(!app.said(/does not take/), 'the server never had to refuse');
});

test('claude: another model does not get the thinking, and older ones no thinking setting', async (t) => {
  const app = await claudeApp(t, [{ calls: ['echo a'] }, { text: 'x' }, { text: 'y' }]);
  await app.onSubmit('go');
  app.cfg.modelId = 'claude-haiku-4-5';
  await app.onSubmit('on');
  const { body } = app.requests.at(-1);
  assert.deepEqual([thoughts(app.requests.at(-1)), body.thinking, body.max_tokens], [0, undefined, 64000]);
  assert.equal(claudeLimits('claude-opus-4-8').adaptive, true);
  assert.equal(claudeLimits('claude-sonnet-4-5-20250929').adaptive, false);
  assert.deepEqual(['claude-opus-5-6', 'claude-haiku-4-5', 'claude-sonnet-4-6'].map((m) => contextWindowFor(m)), [1e6, 200000, 1e6]);
});

test('claude: a declined request runs nothing and says so', async (t) => {
  const app = await claudeApp(t, [{ calls: ['touch /nope'], stop: 'refusal', details: { explanation: 'not allowed' } }]);
  await app.onSubmit('go');
  assert.equal(app.requests.length, 1);
  assert.ok(app.said(/declined this request: not allowed/));
  assert.ok(!app.messages.some((m) => m.tool_calls));
});

// --- other servers ----------------------------------------------------------

const sse = (delta, finish_reason, usage) => ({ choices: [{ delta, finish_reason }], usage });
const aCall = { tool_calls: [{ index: 0, id: 'c1', function: { name: 'bash', arguments: '{"command":"echo hi"}' } }] };

test('openai: reasoning goes back with its tool calls, and LaCLI notes never leave', async (t) => {
  const s = await server(t, ({ send, n }) => send(n === 1
    ? [sse({ reasoning_content: 'let me ' }), sse({ reasoning_content: 'see' }), sse(aCall, 'tool_calls', { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 60 } })]
    : [sse({ content: [{ type: 'thinking', thinking: [] }, { type: 'text', text: 'parts' }] }, 'stop', { prompt_tokens: 120, completion_tokens: 5, prompt_cache_hit_tokens: 100 })]));
  const app = await makeApp(t, [], { provider: 'p', providerDef: { kind: 'openai', baseURL: s.baseURL }, modelId: 'm' });
  await app.onSubmit('go');
  const second = s.requests[1].body.messages.find((m) => m.tool_calls);
  assert.equal(second.reasoning_content, 'let me see');
  assert.ok(!JSON.stringify(s.requests[1].body).includes('"native"'));
  assert.equal(app.messages.at(-1).content, 'parts', 'a reply in parts is read');
  assert.equal(app.usage.cached, 160);
  assert.ok(!('max_tokens' in s.requests[0].body) && !('prompt_cache_key' in s.requests[0].body), 'nothing unusual unless asked for');
  app.cfg.modelId = 'other';
  await app.onSubmit('on');
  assert.ok(!JSON.stringify(s.requests[2].body).includes('let me see'), 'not for another model');
  assert.ok(estimateTokens([{ content: 'x', native: { value: 'y'.repeat(400) } }]) > 100);
});

test('openai: fields a server refuses are left out from then on, other errors are not hidden', async (t) => {
  const s = await server(t, ({ body, send, fail }) => {
    if (body.reasoning_effort) fail('think value "high" is not supported for this model');
    else if (body.stream_options) fail('extra fields not permitted: stream_options');
    else if (body.messages.at(-1).content === 'bad') fail('messages are malformed');
    else send([sse({ content: 'ok' }, 'stop')]);
  });
  const app = await makeApp(t, [], { providerDef: { kind: 'openai', baseURL: s.baseURL }, modelId: 'm', effort: 'high', maxOutputTokens: 9000 });
  await app.onSubmit('go');
  assert.equal(s.requests.length, 3);
  assert.equal(s.requests[2].body.max_tokens, 9000);
  assert.ok(app.said(/does not take an effort setting/) && app.said(/does not take usage reports/));
  await app.onSubmit('on');
  assert.equal(s.requests.length, 4, 'remembered');
  await assert.rejects(async () => {
    for await (const _ of chatStream(app.cfg, { messages: [{ role: 'user', content: 'bad' }] })) { /* read */ }
  }, /HTTP 400: .*malformed/);
});

test('openai: a gateway for Claude gets cache marks when it is configured to', async (t) => {
  const s = await server(t, ({ send }) => send([sse({ content: 'ok' }, 'stop')]));
  const app = await makeApp(t, [], { providerDef: { kind: 'openai', baseURL: s.baseURL, cacheControl: true }, modelId: 'claude-x' });
  await app.onSubmit('go');
  await app.onSubmit('on');
  const { messages } = s.requests[1].body;
  assert.deepEqual(messages.map((m) => marks(m)), [1, 1, 0, 1]);
  assert.equal(typeof app.messages[0].content, 'string', 'the conversation itself is not changed');
});

test('config: limits and models come from the provider when it can be asked', async (t) => {
  const s = await server(t, ({ req, json }) => json(req.url.startsWith('/models?')
    ? { data: [{ id: 'claude-new', display_name: 'Claude New' }] }
    : { id: 'claude-new', max_input_tokens: 500000, max_tokens: 99000, capabilities: { thinking: { types: { adaptive: { supported: true } } }, effort: { supported: false } } }));
  const saved = { ...PROVIDERS.anthropic };
  t.after(() => { Object.assign(PROVIDERS.anthropic, saved); delete process.env.LACLI_TEST_KEY; });
  Object.assign(PROVIDERS.anthropic, { baseURL: s.baseURL, apiKeyEnv: ['LACLI_TEST_KEY'] });
  process.env.LACLI_TEST_KEY = 'k';
  const cfg = new Config();
  cfg.provider = 'anthropic';
  cfg.model = 'claude-new';
  assert.equal(await cfg.discoverWindow(), 500000);
  assert.deepEqual(cfg.modelInfo, { maxOutput: 99000, adaptive: true, effort: false });
  assert.deepEqual(await cfg.listModels('anthropic'), [{ id: 'claude-new', label: 'Claude New' }]);
  assert.equal(s.requests[0].headers['x-api-key'], 'k');
});
