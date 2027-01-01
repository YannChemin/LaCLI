// ---------------------------------------------------------------------------
// Context accounting: how full is the window, and what is the window.
//
// Servers report the real prompt size in their usage block, but only *after*
// the request, and only for that request. Between requests the conversation
// grows (tool output is the big part), so LaCLI needs its own estimate to
// decide when to compact: a plain characters/4 heuristic, which is what the
// agents with the same problem use (aider counts characters per encoding,
// opencode estimates then trusts the server). Anything the server actually
// reported wins over the estimate.
// ---------------------------------------------------------------------------

/** Tokens cost roughly four characters of English text; underestimating is the
 *  wrong way to be wrong, so round up and add per-message envelope overhead. */
export function estimateTokens(messages = []) {
  let chars = 0;
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    chars += typeof m.content === 'string' ? m.content.length : 0;
    if (typeof m.native?.value === 'string') chars += m.native.value.length; // reasoning that goes back
    for (const tc of m.tool_calls || []) {
      chars += (tc?.function?.arguments || '').length + (tc?.function?.name || '').length + 24;
    }
    chars += 16; // role, ids, JSON envelope
  }
  return Math.ceil(chars / 4);
}

/** The window a model is assumed to have, until it says otherwise.
 *  Ordered: first match on the model id wins. Values are the *input* capacity
 *  people actually deploy these models with; a wrong guess is corrected the
 *  first time the server complains (see contextLimitFromError). */
export const CONTEXT_TABLE = [
  [/claude-(2|3|instant)|claude-(opus|sonnet|haiku)-4(-[015])?(-\d{8})?$/i, 200000],
  [/claude.*(opus|sonnet|haiku|fable|mythos)/i, 1000000],
  [/\bgpt-4\.1(nano|-mini)?\b/i, 1000000],
  [/\bgpt-(4o|4\.1|5|5\.1)\b/i, 128000],
  [/\bo[1-4](-mini|-preview)?\b/i, 200000],
  [/codestral/i, 256000],
  [/(mistral|devstral|pixtral|magistral).*(large|small|3)/i, 128000],
  [/llama-?3[.-]?[1-9]/i, 128000],
  [/(qwen|qwq|deepseek|r1)(-|[._]|$)/i, 128000],
  [/(gemma|phi)[ -]?[2-9]/i, 32768],
  [/minimax|abab/i, 1000000],
];

/** For a server that cuts a long prompt without saying so (Ollama): assume an
 *  ordinary chat window until it reports its own. */
export const DEFAULT_CONTEXT = 32768;

/** The window of a model id, or 0 when nothing is known about it. Guessing low
 *  is not the careful choice it looks like: a 262k model taken for a 32k one
 *  spends the session summarizing. Servers name the limit when it is passed. */
export function contextWindowFor(modelId, fallback = 0) {
  const id = String(modelId || '');
  for (const [re, tokens] of CONTEXT_TABLE) if (re.test(id)) return tokens;
  return fallback;
}

/** "This model's maximum context length is 262144 tokens. However, your prompt
 *  contains 262156 input tokens…" — vLLM, llama.cpp, OpenAI and friends all
 *  name the real limit when you cross it. Take it: a server that says 262144
 *  does, and the next compaction is sized against the truth.
 *  Returns the window in tokens, or null. */
export function contextLimitFromError(message) {
  const text = String(message || '');
  const patterns = [
    /maximum context length is\s*([\d,]+)\s*tokens?/i,
    /context length(?: of)?\s*(?:is|:)?\s*([\d,]+)\s*tokens?/i,
    /(?:model|max|context)[ _](?:window|length)\D{0,20}([\d,]{4,})/i,
    /exceeds (?:the )?(?:model'?s )?(?:maximum )?context(?: length)?(?: limit)? of\s*([\d,]+)/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      const n = Number(m[1].replace(/,/g, ''));
      if (Number.isFinite(n) && n >= 512) return n;
    }
  }
  return null;
}

/** The window a server states in its model list. vLLM, llama.cpp, LM Studio,
 *  OpenRouter and Mistral each have their own name for it. */
export function windowFromModelEntry(entry) {
  for (const key of ['max_model_len', 'loaded_context_length', 'n_ctx', 'context_length', 'context_window', 'max_context_length']) {
    const n = Number(entry?.[key] ?? entry?.meta?.[key]);
    if (n >= 512) return n;
  }
  return null;
}

/** True when the error is about size, whatever the wording was. */
export function isContextOverflow(message) {
  return /context(?: length| window)?|too many tokens|token limit|input_tokens/i
    .test(String(message || ''))
    && /exceed|over|larger|too long|maximum|greater/i.test(String(message || ''));
}

/** The prompt size at which to compact. By default as late as is safe: what is
 *  kept free is room for the next answer and for the summary itself, 15% of
 *  the window and at least 16k tokens, though never over a quarter of a small
 *  window (the reserve opencode uses). `at` is a share of the window from the
 *  config and replaces that rule. 0 when the window is unknown. */
export function compactCeiling(window, at = null) {
  if (!(window > 0)) return 0;
  if (at) return Math.floor(window * at);
  return window - Math.min(Math.max(Math.floor(window * 0.15), 16_000), Math.floor(window / 4));
}

/** Decide, from what is known, whether it is time to compact. */
export function shouldCompact({ used, window, at = null, messages = 0, minMessages = 4 }) {
  const ceiling = compactCeiling(window, at);
  return ceiling > 0 && messages >= minMessages && used >= ceiling;
}

/** What replaces the output of an old tool call. */
export const CLEARED = '[old tool output removed to save room; run the tool again if it is needed]';

/** First remedy for a full window: empty the old tool outputs. They are most
 *  of a coding session, the files are still on disk, and nothing that was said
 *  is lost. The newest `protect` tokens of output stay. Returns the tokens
 *  saved; changes the messages in place only when that is at least `atLeast`. */
export function pruneToolOutput(messages, { protect = 40_000, atLeast = 20_000 } = {}) {
  let seen = 0;
  let saved = 0;
  const old = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'tool' || typeof m.content !== 'string') continue;
    const size = Math.ceil(m.content.length / 4);
    seen += size;
    if (seen <= protect || size < 100) continue;
    old.push(m);
    saved += size - Math.ceil(CLEARED.length / 4);
  }
  if (saved < atLeast) return 0;
  for (const m of old) m.content = CLEARED;
  return saved;
}

/** 128000 → "128k", 1500 → "1.5k". The status line has better things to do. */
export function formatTokens(n) {
  const v = Number(n) || 0;
  if (v < 1000) return String(v);
  const k = v / 1000;
  return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`;
}
