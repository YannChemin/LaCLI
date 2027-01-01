#!/usr/bin/env node
// Does a model server reuse the start of a prompt it has just read? Measured,
// for servers that do not report it.
//
//   node scripts/cache-test.mjs [--rounds 5] [--tokens 20000] [--provider P] [--model M]
//
// Uses the provider, model and key of the LaCLI config. Sends made-up text only.
// Each round asks three things and times the first token of each answer:
//   short   a few words: the network, the queue and the gateway
//   new     a long prompt that starts with a random number, so nothing is cached
//   again   the same long text with another question at the end, so only a cache
//           of the prompt's start can help, not one of whole answers
// The requests alternate, so a server that gets busier slows all three alike.
//
// Progress shows in MetaMonitor: https://github.com/YannChemin/MetaMonitor
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

import { Config } from '../src/config.js';

const { values: opt } = parseArgs({
  options: {
    rounds: { type: 'string', default: '5' }, tokens: { type: 'string', default: '20000' },
    provider: { type: 'string' }, model: { type: 'string' },
  },
});
const rounds = Number(opt.rounds);
const size = Number(opt.tokens);
const die = (why) => { console.error(`cache-test: ${why}`); process.exit(1); };
if (!Number.isInteger(rounds) || rounds < 3) die('--rounds must be a whole number, 3 or more');
if (!(size >= 200)) die('--tokens must be 200 or more');

const cfg = new Config();
if (opt.provider && !cfg.providers[opt.provider]) die(`unknown provider: ${opt.provider}`);
if (opt.provider) { cfg.provider = opt.provider; cfg.model = null; }
if (opt.model) cfg.model = opt.model;
const def = cfg.providerDef;
if (def.kind !== 'openai') die('this provider reports its cache itself: see /context in LaCLI');
if (!cfg.modelId) die('no model chosen: use --model');

const slot = `lacli-cache-test-${process.pid}`;
const report = (...args) => { try { spawnSync('mmctl', args, { stdio: 'ignore', timeout: 1000 }); } catch { /* optional */ } };

/** Milliseconds to the first token, and what the server said about usage. */
async function ask(content) {
  const started = performance.now();
  const res = await fetch(`${def.baseURL}/chat/completions`, {
    method: 'POST',
    signal: AbortSignal.timeout(120_000),
    headers: { 'Content-Type': 'application/json', ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}) },
    body: JSON.stringify({
      model: cfg.modelId, messages: [{ role: 'user', content }], max_tokens: 8, stream: true, stream_options: { include_usage: true },
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  let first = null;
  let usage = null;
  let buf = '';
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    const now = performance.now();
    buf += decoder.decode(chunk, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      let json;
      try { json = JSON.parse(line.slice(5)); } catch { continue; }
      if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
      usage = json.usage || usage;
      const d = json.choices?.[0]?.delta;
      if (d && (d.content || d.reasoning || d.reasoning_content)) first ??= now - started;
    }
  }
  if (first === null) throw new Error('the answer held no text to time');
  return { ms: first, usage };
}

const median = (list) => { const s = [...list].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const sec = (ms) => `${(ms / 1000).toFixed(2)} s`.padStart(8);

/** About `tokens` tokens of made-up text that nobody has sent before. */
function longText(tokens) {
  const lines = [`Record ${randomBytes(8).toString('hex')}.`];
  for (let i = 0; i < tokens / 12; i++) lines.push(`Item ${i} has the value ${(i * 7919) % 1000}.`);
  return lines.join('\n');
}

const rows = [];
let asked = 0;
const step = async (content) => {
  report('set', slot, String(asked), '--of', String(rounds * 3), '-n', 'LaCLI cache test', '-d', `request ${asked + 1}/${rounds * 3}`, '--pid', String(process.pid));
  const r = await ask(content);
  asked += 1;
  return r;
};

console.log(`${cfg.provider} · ${cfg.modelId} · ${rounds} rounds of 3 requests, about ${size} tokens each for the long ones`);
console.log('round     short       new     again');
try {
  await ask('Say hello.'); // wakes the model and the connection; not counted
  for (let i = 1; i <= rounds; i++) {
    const text = longText(size);
    const short = await step(`Say hello ${randomBytes(4).toString('hex')}.`);
    const fresh = await step(`${text}\n\nWhat is the value of item 3?`);
    const again = await step(`${text}\n\nHow many items are there?`);
    rows.push({ short, fresh, again });
    console.log(`${String(i).padStart(5)}  ${sec(short.ms)}  ${sec(fresh.ms)}  ${sec(again.ms)}`);
  }
} catch (err) {
  report('fail', slot, '-d', String(err.message).slice(0, 100));
  die(`stopped after ${asked} requests: ${err.message}`);
}
report('done', slot);

const short = median(rows.map((r) => r.short.ms));
const fresh = median(rows.map((r) => r.fresh.ms));
const again = median(rows.map((r) => r.again.ms));
console.log(`median ${sec(short)}  ${sec(fresh)}  ${sec(again)}`);

const last = rows.at(-1).again.usage;
const cached = last?.prompt_tokens_details?.cached_tokens ?? last?.prompt_cache_hit_tokens ?? last?.num_cached_tokens ?? last?.cached_tokens;
console.log(`\nlong prompt: ${last?.prompt_tokens ?? 'unknown number of'} tokens; the server ${cached === undefined || cached === null ? 'does not report cached tokens' : `reports ${cached} of them as cached`}`);

// Reading the prompt is what a cache saves; the rest is there either way.
const reading = fresh - short;
const spread = Math.max(...rows.map((r) => r.short.ms)) - Math.min(...rows.map((r) => r.short.ms));
if (reading < 300 || reading < spread) {
  console.log('result: cannot tell. Reading the long prompt takes too little time next to the noise; try a larger --tokens.');
} else {
  // Round by round: a median would hide a cache that only helps now and then.
  const hits = rows.filter((r) => r.fresh.ms - r.again.ms >= reading / 2).length;
  const text = `The second time was much faster in ${hits} of ${rounds} rounds (median ${sec(fresh).trim()} → ${sec(again).trim()})`;
  if (hits >= rounds * 0.8) console.log(`result: the server caches. ${text}.`);
  else if (hits === 0) console.log(`result: no sign of a cache. ${text}.`);
  else console.log(`result: not clear. ${text}. Several machines behind one address, or a busy server, look like this; try more --rounds.`);
}
