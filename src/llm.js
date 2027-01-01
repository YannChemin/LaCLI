// ---------------------------------------------------------------------------
// Minimal streaming chat client for OpenAI-compatible and Anthropic APIs.
// Emits deltas through an async iterator; supports tool calls and aborts.
// ---------------------------------------------------------------------------

export class LLMError extends Error {
  constructor(message, { status, body, retryable = false, retryAfter } = {}) {
    super(message);
    this.status = status;
    this.body = body;
    this.retryAfterMs = Number(retryAfter) > 0 ? Math.min(Number(retryAfter), 600) * 1000 : 0;
    this.retryable = retryable; // the connection failed, not the request
  }
}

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

// --- OpenAI-compatible ------------------------------------------------------

async function* streamOpenAI(cfg, { messages, tools, signal, onData }) {
  const def = cfg.providerDef;
  const body = {
    model: cfg.modelId,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (tools?.length) {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
  }

  const res = await fetch(`${def.baseURL}/chat/completions`, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    throw new LLMError(`HTTP ${res.status}: ${await readError(res)}`, { status: res.status, retryAfter: res.headers.get('retry-after') });
  }

  // Accumulators for tool-call assembly across deltas.
  const toolCalls = new Map(); // index -> {id,name,args}
  let usage = null;
  let stop = null;

  for await (const data of sseLines(res, onData)) {
    if (data === '[DONE]') break;
    let json;
    try { json = JSON.parse(data); } catch { continue; }
    if (json.error) throw new LLMError(json.error.message || 'provider error');
    if (json.usage) usage = json.usage;
    if (json.choices?.[0]?.finish_reason) stop = json.choices[0].finish_reason;
    const delta = json.choices?.[0]?.delta;
    if (!delta) continue;
    if (typeof delta.content === 'string' && delta.content.length) {
      yield { type: 'text', text: delta.content };
    }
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
  }
  if (usage) yield { type: 'usage', usage };
  if (stop) yield { type: 'stop', reason: stop };
}

// --- Anthropic --------------------------------------------------------------

async function* streamAnthropic(cfg, { messages, tools, signal, onData }) {
  const def = cfg.providerDef;
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const rest = messages.filter((m) => m.role !== 'system');

  // Convert OpenAI-shaped messages to Anthropic shape.
  const anthropicMessages = [];
  for (const m of rest) {
    if (m.role === 'assistant' && m.tool_calls) {
      const content = [];
      if (m.content) content.push({ type: 'text', text: m.content });
      for (const tc of m.tool_calls) {
        content.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input: JSON.parse(tc.function.arguments || '{}') });
      }
      anthropicMessages.push({ role: 'assistant', content });
    } else if (m.role === 'tool') {
      anthropicMessages.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content }],
      });
    } else {
      anthropicMessages.push({ role: m.role, content: m.content });
    }
  }

  const body = {
    model: cfg.modelId,
    max_tokens: 8192,
    stream: true,
    messages: anthropicMessages,
  };
  if (system) body.system = system;
  if (tools?.length) {
    body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  }

  const res = await fetch(`${def.baseURL}/messages`, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': cfg.apiKey || '',
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    throw new LLMError(`HTTP ${res.status}: ${await readError(res)}`, { status: res.status, retryAfter: res.headers.get('retry-after') });
  }

  let currentTool = null;
  for await (const data of sseLines(res, onData)) {
    if (!data) continue;
    let json;
    try { json = JSON.parse(data); } catch { continue; }
    if (json.type === 'error') throw new LLMError(json.error?.message || 'anthropic error');
    if (json.type === 'content_block_start' && json.content_block?.type === 'tool_use') {
      currentTool = { id: json.content_block.id, name: json.content_block.name, args: '' };
    } else if (json.type === 'message_start' && json.message?.usage) {
      // The prompt size arrives here, before any text: cached or not, all of
      // it sits in the context window, so count every input field.
      const u = json.message.usage;
      yield {
        type: 'usage',
        usage: {
          prompt_tokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0)
            + (u.cache_creation_input_tokens || 0),
        },
      };
    } else if (json.type === 'content_block_delta') {
      const d = json.delta;
      if (d?.type === 'text_delta' && d.text) yield { type: 'text', text: d.text };
      if (d?.type === 'input_json_delta' && currentTool) currentTool.args += d.partial_json || '';
    } else if (json.type === 'content_block_stop' && currentTool) {
      yield {
        type: 'tool_call',
        tool_call: {
          id: currentTool.id,
          type: 'function',
          function: { name: currentTool.name, arguments: currentTool.args || '{}' },
        },
      };
      currentTool = null;
    } else if (json.type === 'message_delta') {
      if (json.usage) yield { type: 'usage', usage: { output_tokens: json.usage.output_tokens } };
      if (json.delta?.stop_reason) yield { type: 'stop', reason: json.delta.stop_reason };
    }
  }
}

// --- Public API ---------------------------------------------------------------

/** Stop reasons that mean the output limit cut the reply short. */
export const TRUNCATED = new Set(['length', 'max_tokens']);

/** Failures of a connection that was working: worth sending again. A refused
 *  connection is not one of them, nobody is listening there. */
const DROPPED = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'ECONNRESET']);

/**
 * Stream one completion. Yields {type:'text'|'tool_calls'|'tool_call'|'usage'|'stop'}.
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

/** Normalize Anthropic-style single tool_call events into an array. */
export function collectToolCalls(events) {
  const calls = [];
  for (const e of events) {
    if (e.type === 'tool_calls') calls.push(...e.tool_calls);
    if (e.type === 'tool_call') calls.push(e.tool_call);
  }
  return calls;
}