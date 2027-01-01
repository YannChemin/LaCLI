// ---------------------------------------------------------------------------
// Minimal streaming chat client for OpenAI-compatible and Anthropic APIs.
// Emits deltas through an async iterator; supports tool calls and aborts.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';

import { isContextOverflow } from './context.js';

export class LLMError extends Error {
  constructor(message, { status, body, retryable = false, retryAfter } = {}) {
    super(message);
    this.status = status;
    this.body = body;
    this.retryAfterMs = Number(retryAfter) > 0 ? Math.min(Number(retryAfter), 600) * 1000 : 0;
    this.retryable = retryable; // the connection failed, not the request
  }
}

/** Is the same request worth sending again? */
export const isTransient = (err) => Boolean(err.retryable) || [408, 429, 500, 502, 503, 504, 529].includes(err.status);

/** An answer without the reasoning that some models write into it. */
export const withoutThinking = (text) => text.replace(/<think>[\s\S]*?<\/think>/g, '').trim();

async function* sseLines(res, onData) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    onData?.();
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
}

async function readError(res) {
  let body = '';
  // Trim: a trailing newline in the provider body would otherwise become an
  // empty transcript line when the error is appended.
  try { body = (await res.text()).trim().slice(0, 500); } catch { /* ignore */ }
  return body;
}

// --- Optional request fields --------------------------------------------------

/** Fields a server has refused, by endpoint and model: `https://…|model` → names. */
const refused = new Map();

/** What an error about an optional field looks like. Everything here improves a
 *  request but is not needed for it, so a server that does not know a field
 *  costs one extra request and not the session. */
const OPTIONAL = {
  history: /thinking.{0,80}(block|signature)|signature.{0,80}thinking|bound to a different|reasoning_(content|details)/is,
  // Ollama: 'think value "low" is not supported', '… does not support thinking'.
  effort: /reasoning[_ ]?effort|output_config|\beffort\b|think value|support thinking/i,
  thinking: /\bthinking\b/i,
  cache: /cache_control|prompt_cache_key/i,
  usage: /stream_options|include_usage/i,
  limit: /max_(completion_|output_)?tokens/i,
};

/** POST a streaming request. `build(skip)` makes the body without the fields in
 *  `skip` and reports the optional ones it did use in `used`. */
async function* open(cfg, url, headers, signal, build) {
  const key = `${url}|${cfg.modelId}`;
  for (;;) {
    const skip = refused.get(key) || new Set();
    const used = new Set();
    const body = build(skip, used);
    const res = await fetch(url, {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    if (res.ok) return res;
    const text = await readError(res);
    const name = (res.status === 400 || res.status === 422) && !isContextOverflow(text)
      && Object.keys(OPTIONAL).find((n) => used.has(n) && OPTIONAL[n].test(text));
    if (!name) {
      throw new LLMError(`HTTP ${res.status}: ${text}`, { status: res.status, retryAfter: res.headers.get('retry-after') });
    }
    refused.set(key, new Set([...skip, name]));
    yield { type: 'refused', name };
  }
}

const hostOf = (url) => { try { return new URL(url).hostname; } catch { return ''; } };
const isClaude = (id) => /claude|anthropic\//i.test(id || '');

// --- OpenAI-compatible ------------------------------------------------------

/** How many prompt tokens came from the cache of the server. Each has its own name for it. */
function cachedTokens(u) {
  return u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.num_cached_tokens ?? u.cached_tokens;
}

/** Messages as the server may see them: without what LaCLI notes for itself. The
 *  reasoning of a reply goes back with its tool calls, to the model that wrote
 *  it and under the name it used. DeepSeek and Kimi insist on that. */
function plainMessages(cfg, messages, withReasoning, used) {
  return messages.map(({ native, ...m }) => {
    if (!withReasoning || !native?.field || native.model !== modelKey(cfg) || !m.tool_calls) return m;
    used.add('history');
    return { ...m, [native.field]: native.value };
  });
}

const modelKey = (cfg) => `${cfg.provider || ''}/${cfg.modelId}`;

/** Cache marks in the style of Claude, for gateways that pass them on. */
function markParts(messages) {
  const mark = (m) => (typeof m?.content === 'string' && m.content
    ? { ...m, content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }] } : m);
  const out = messages.slice();
  out[0] = mark(out[0]);
  const ends = out.map((m, i) => (i && m.role !== 'assistant' && out[i + 1]?.role !== m.role ? i : 0)).filter(Boolean);
  for (const i of ends.slice(-2)) out[i] = mark(out[i]);
  return out;
}

/** Pieces of `reasoning_details` belong together by index. */
function mergeDetails(list, parts) {
  for (const { index = list.length, ...part } of parts) {
    const slot = (list[index] ??= {});
    for (const [k, v] of Object.entries(part)) {
      slot[k] = /^(text|summary|data)$/.test(k) && typeof slot[k] === 'string' && typeof v === 'string' ? slot[k] + v : v ?? slot[k];
    }
  }
}

async function* streamOpenAI(cfg, { messages, tools, signal, onData }) {
  const def = cfg.providerDef;
  const host = hostOf(def.baseURL);
  const openRouter = /(^|\.)openrouter\.ai$/.test(host);
  const marks = def.cacheControl ?? (openRouter && isClaude(cfg.modelId));
  const res = yield* open(cfg, `${def.baseURL}/chat/completions`, cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}, signal, (skip, used) => {
    const use = (name, wanted = true) => { if (!wanted || skip.has(name)) return false; used.add(name); return true; };
    const plain = plainMessages(cfg, messages, !skip.has('history'), used);
    const body = { model: cfg.modelId, messages: marks && use('cache') ? markParts(plain) : plain, stream: true };
    if (use('usage')) body.stream_options = { include_usage: true };
    // Most servers cache the start of a prompt by themselves. These two also
    // take a key that sends the requests of a session to the same cache.
    if (/^api\.(openai\.com|mistral\.ai)$/.test(host) && cfg.cacheKey && use('cache')) body.prompt_cache_key = String(cfg.cacheKey).slice(0, 64);
    if (cfg.effort && use('effort')) body.reasoning_effort = cfg.effort;
    if (cfg.maxOutputTokens && use('limit')) body[host === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens'] = cfg.maxOutputTokens;
    if (tools?.length) {
      body.tools = tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    return body;
  });

  // Accumulators for tool-call assembly across deltas.
  const toolCalls = new Map(); // index -> {id,name,args}
  let usage = null;
  let stop = null;
  let reasoning = null; // { field, value }
  const details = [];

  for await (const data of sseLines(res, onData)) {
    if (data === '[DONE]') break;
    let json;
    try { json = JSON.parse(data); } catch { continue; }
    if (json.error) throw new LLMError(json.error.message || 'provider error');
    if (json.usage) usage = json.usage;
    if (json.choices?.[0]?.finish_reason) stop = json.choices[0].finish_reason;
    const delta = json.choices?.[0]?.delta;
    if (!delta) continue;
    // Mistral's reasoning models send a list of text and thinking parts.
    const text = Array.isArray(delta.content)
      ? delta.content.filter((c) => c?.type === 'text').map((c) => c.text || '').join('') : delta.content;
    if (typeof text === 'string' && text.length) yield { type: 'text', text };
    for (const field of ['reasoning_content', 'reasoning']) {
      if (typeof delta[field] !== 'string' || !delta[field] || (reasoning && reasoning.field !== field)) continue;
      reasoning ??= { field, value: '' };
      reasoning.value += delta[field];
    }
    if (openRouter && Array.isArray(delta.reasoning_details)) mergeDetails(details, delta.reasoning_details);
    for (const tc of delta.tool_calls || []) {
      const slot = toolCalls.get(tc.index) || { id: '', name: '', args: '' };
      if (tc.id) slot.id = tc.id;
      if (tc.function?.name) slot.name += tc.function.name;
      if (tc.function?.arguments) slot.args += tc.function.arguments;
      toolCalls.set(tc.index, slot);
    }
  }

  if (toolCalls.size) {
    yield {
      type: 'tool_calls',
      tool_calls: [...toolCalls.values()].map((t) => ({
        id: t.id,
        type: 'function',
        function: { name: t.name, arguments: t.args || '{}' },
      })),
    };
    const kept = details.length ? { field: 'reasoning_details', value: details.filter(Boolean) } : reasoning;
    if (kept) yield { type: 'native', native: { model: modelKey(cfg), ...kept } };
  }
  if (usage) yield { type: 'usage', usage: { ...usage, cached_tokens: cachedTokens(usage) } };
  if (stop) yield { type: 'stop', reason: stop };
}

// --- Anthropic --------------------------------------------------------------

/** What a Claude model can do, when its server has not said. Models before 4.6
 *  have no adaptive thinking. */
export function claudeLimits(id) {
  if (/claude-(3|2|instant)/i.test(id)) return { maxOutput: /3-[57]/.test(id) ? 8192 : 4096, adaptive: false, effort: false };
  if (/claude-(opus|sonnet|haiku)-4(-[015])?(-\d{8})?$/i.test(id)) {
    return { maxOutput: /opus-4(-[01])?(-\d{8})?$/i.test(id) ? 32_000 : 64_000, adaptive: false, effort: false };
  }
  return { maxOutput: 128_000, adaptive: true, effort: true };
}

/** The conversation in the shape of the Messages API. A reply of this model goes
 *  back exactly as it came, thinking included, as long as everything before it
 *  is what the model saw then: newer models refuse thinking whose history was
 *  edited, and LaCLI edits it when it makes room. `key` in the result is the
 *  fingerprint to keep with the next reply. */
function claudeRequest(cfg, { messages, tools, native = true }) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const defs = (tools || []).map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  const hash = createHash('sha256');
  const seen = (value) => hash.update(JSON.stringify(value)).update('\n');
  const key = () => hash.copy().digest('hex').slice(0, 32);
  seen([modelKey(cfg), system, defs]);
  const out = [];
  let replayed = false;
  let open = null; // the user turn being put together
  const close = () => { if (open) { seen(open); out.push(open); open = null; } };
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role !== 'assistant') {
      // All results of a turn belong in one message, or the model learns to
      // stop calling tools side by side.
      open ??= { role: 'user', content: [] };
      if (m.role === 'tool') open.content.push({ type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content || '(no output)' });
      else if (m.content) open.content.push({ type: 'text', text: m.content });
      continue;
    }
    close();
    let content;
    if (native && m.native?.content && m.native.key === key()) {
      content = m.native.content;
      replayed = true;
    } else {
      content = m.content ? [{ type: 'text', text: m.content }] : [];
      for (const tc of m.tool_calls || []) {
        let input = {};
        try { input = JSON.parse(tc.function.arguments || '{}'); } catch { /* was never run */ }
        content.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input });
      }
    }
    if (!content.length) continue;
    const turn = { role: 'assistant', content };
    seen(turn);
    out.push(turn);
  }
  close();
  return { system, tools: defs, messages: out.filter((m) => m.content.length), key: key(), replayed };
}

/** Everything up to a mark is read from the cache next time. The marks: tools
 *  and system prompt, the newest turn, and the one before it, which is where
 *  the last request left its mark. */
function markTurns(req) {
  const mark = (block) => ({ ...block, cache_control: { type: 'ephemeral' } });
  const users = req.messages.map((m, i) => (m.role === 'user' ? i : -1)).filter((i) => i >= 0).slice(-2);
  return {
    ...req,
    system: req.system ? [mark({ type: 'text', text: req.system })] : '',
    messages: req.messages.map((m, i) => (users.includes(i) ? { ...m, content: [...m.content.slice(0, -1), mark(m.content.at(-1))] } : m)),
  };
}

async function* streamAnthropic(cfg, { messages, tools, signal, onData }) {
  const def = cfg.providerDef;
  const can = { ...claudeLimits(cfg.modelId), ...cfg.modelInfo };
  let key = '';
  const res = yield* open(cfg, `${def.baseURL}/messages`, { 'x-api-key': cfg.apiKey || '', 'anthropic-version': '2023-06-01' }, signal, (skip, used) => {
    const use = (name, wanted = true) => { if (!wanted || skip.has(name)) return false; used.add(name); return true; };
    let req = claudeRequest(cfg, { messages, tools, native: !skip.has('history') });
    key = req.key;
    if (req.replayed) used.add('history');
    if (use('cache')) req = markTurns(req);
    const limit = use('limit') ? cfg.maxOutputTokens || can.maxOutput : 8192; // refused: the model allows less
    const body = { model: cfg.modelId, max_tokens: limit, stream: true, messages: req.messages };
    if (req.system) body.system = req.system;
    if (req.tools.length) body.tools = req.tools;
    if (use('thinking', can.adaptive)) body.thinking = { type: 'adaptive' };
    if (use('effort', can.effort && Boolean(cfg.effort))) body.output_config = { effort: cfg.effort };
    return body;
  });

  const blocks = []; // the reply as it came
  let prompt = null;
  let stop = null;
  for await (const data of sseLines(res, onData)) {
    if (!data) continue;
    let json;
    try { json = JSON.parse(data); } catch { continue; }
    if (json.type === 'error') {
      throw new LLMError(json.error?.message || 'anthropic error', { retryable: /overloaded|api_error|rate_limit/.test(json.error?.type || '') });
    }
    if (json.type === 'message_start' && json.message?.usage) {
      // The prompt size arrives here, before any text: cached or not, all of
      // it sits in the context window, so count every input field.
      const u = json.message.usage;
      prompt = {
        prompt_tokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
        cached_tokens: u.cache_read_input_tokens || 0,
      };
      yield { type: 'usage', usage: prompt };
    } else if (json.type === 'content_block_start') {
      blocks[json.index] = { ...json.content_block };
      if (json.content_block?.type === 'tool_use') blocks[json.index].input = '';
    } else if (json.type === 'content_block_delta') {
      const d = json.delta || {};
      const block = blocks[json.index] || {};
      if (d.type === 'text_delta' && d.text) { block.text = (block.text || '') + d.text; yield { type: 'text', text: d.text }; }
      if (d.type === 'input_json_delta') block.input += d.partial_json || '';
      if (d.type === 'thinking_delta') block.thinking = (block.thinking || '') + (d.thinking || '');
      if (d.type === 'signature_delta') block.signature = (block.signature || '') + (d.signature || '');
    } else if (json.type === 'content_block_stop' && blocks[json.index]?.type === 'tool_use') {
      const block = blocks[json.index];
      const args = block.input || '{}';
      try { block.input = JSON.parse(args); } catch { block.input = null; }
      yield { type: 'tool_call', tool_call: { id: block.id, type: 'function', function: { name: block.name, arguments: args } } };
    } else if (json.type === 'message_delta') {
      if (json.usage) yield { type: 'usage', usage: { completion_tokens: json.usage.output_tokens } };
      if (json.delta?.stop_reason) {
        stop = json.delta.stop_reason;
        yield { type: 'stop', reason: stop, detail: json.delta.stop_details?.explanation };
      }
    }
  }
  const content = blocks.filter((b) => b && !(b.type === 'text' && !b.text));
  if (/^(end_turn|tool_use|stop_sequence)$/.test(stop || '') && content.some((b) => /thinking$/.test(b.type)) && content.every((b) => b.input !== null)) {
    yield { type: 'native', native: { key, content } };
  }
}

// --- Public API ---------------------------------------------------------------

/** Stop reasons that mean the output limit cut the reply short. */
export const TRUNCATED = new Set(['length', 'max_tokens', 'model_context_window_exceeded']);

/** Failures of a connection that was working: worth sending again. A refused
 *  connection is not one of them, nobody is listening there. */
const DROPPED = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'ECONNRESET']);

/**
 * Stream one completion. Yields {type:'text'|'tool_calls'|'tool_call'|'usage'|'stop'|'native'|'refused'}.
 * `native` is what this model wants back with its reply; keep it on the message.
 * Returns nothing; collect tool_calls from the yielded events. A server that
 * goes silent for cfg.stallMs is given up on, with a retryable error.
 */
export async function* chatStream(cfg, { messages, tools, signal }) {
  const stream = cfg.providerDef.kind === 'anthropic' ? streamAnthropic : streamOpenAI;
  const stallMs = cfg.stallMs || 290_000;
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(signal.reason);
  if (signal?.aborted) onAbort();
  signal?.addEventListener('abort', onAbort, { once: true });
  let stalled = false;
  let timer = null;
  const onData = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { stalled = true; ctrl.abort(); }, stallMs);
  };
  onData();
  try {
    yield* stream(cfg, { messages, tools, signal: ctrl.signal, onData });
  } catch (err) {
    if (stalled && !signal?.aborted) {
      throw new LLMError(`no answer from the model for ${Math.round(stallMs / 1000)}s`, { retryable: true });
    }
    if (DROPPED.has(err.cause?.code)) {
      throw new LLMError(`connection to the model lost (${err.cause.code})`, { retryable: true });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
