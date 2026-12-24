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
  [/claude.*(opus|sonnet|haiku)/i, 200000],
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

/** Unknown model: assume an ordinary chat window, not a long-context one. */
export const DEFAULT_CONTEXT = 32768;

export function contextWindowFor(modelId, fallback = DEFAULT_CONTEXT) {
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

/** True when the error is about size, whatever the wording was. */
export function isContextOverflow(message) {
  return /context(?: length| window)?|too many tokens|token limit|input_tokens/i
    .test(String(message || ''))
    && /exceed|over|larger|too long|maximum|greater/i.test(String(message || ''));
}

/** Where the automatic compaction fires, as a fraction of the window. Half
 *  leaves room for a long tool-heavy answer *after* the summary, and keeps the
 *  prompt well clear of the limit even when the estimate is off by a third. */
export const COMPACT_AT = 0.5;

/** Decide, from what is known, whether it is time to compact. */
export function shouldCompact({ used, window, at = COMPACT_AT, messages = 0, minMessages = 4 }) {
  if (!window || window <= 0) return false;
  if (messages < minMessages) return false;
  return used >= window * at;
}

/** 128000 → "128k", 1500 → "1.5k". The status line has better things to do. */
export function formatTokens(n) {
  const v = Number(n) || 0;
  if (v < 1000) return String(v);
  const k = v / 1000;
  return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`;
}
