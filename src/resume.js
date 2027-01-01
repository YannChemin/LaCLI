// ---------------------------------------------------------------------------
// Cross-agent session discovery & resume.
//
// Looks for previous session/cache information produced by Vibe, Claude Code,
// OpenCode, Goose and Aider for the current folder, evaluates freshness and
// relevance, and turns the latest suitable one into LaCLI messages so the work
// can continue seamlessly.
//
// Zero npm dependencies. SQLite access (OpenCode) uses the system `sqlite3`
// CLI or Python's stdlib sqlite3 when available; no external service is used.
// ---------------------------------------------------------------------------

import { execFile } from 'node:child_process';
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_MESSAGES = 160;       // cap imported context
const MAX_CHARS = 120_000;      // cap total imported characters
const MAX_PART = 8_000;         // cap per message

function safeJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function safeRead(path) {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}

function safeStat(path) {
  try { return statSync(path); } catch { return null; }
}

/** Read at most `bytes` from the start of a (possibly huge) file. */
function readHead(path, bytes = 128_000) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(Math.min(bytes, Math.max(0, fstatSync(fd).size)));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Read the last `bytes` of a file, aligned to a line boundary. */
function readTail(path, bytes = 512_000) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(bytes, size);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    let text = buf.toString('utf8');
    const nl = text.indexOf('\n');
    if (nl !== -1 && len < size) text = text.slice(nl + 1);
    return text;
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function toISO(ms) {
  if (!ms || !Number.isFinite(Number(ms))) return null;
  const n = Number(ms);
  const d = new Date(n < 1e12 ? n * 1000 : n);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function parseTime(value) {
  if (value == null) return null;
  if (typeof value === 'number') return toISO(value);
  const s = String(value);
  const n = Number(s);
  if (s.trim() && Number.isFinite(n)) return toISO(n);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function sameOrUnder(cwd, target) {
  if (!target) return false;
  const a = resolve(cwd);
  const b = resolve(target);
  const rel = relative(a, b);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}

function scorePath(cwd, target) {
  if (!target) return -1;
  if (resolve(cwd) === resolve(target)) return 2;
  if (sameOrUnder(cwd, target)) return 1;
  if (sameOrUnder(target, cwd)) return 0; // parent project dir
  return -1;
}

function cleanText(s, max = MAX_PART) {
  if (typeof s !== 'string') return '';
  const t = s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
  if (!t) return '';
  return t.length > max ? t.slice(0, max) + '\n… [truncated]' : t;
}

function pushMsg(out, role, content) {
  const text = cleanText(content);
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.role === role) {
    last.content += `\n\n${text}`;
    return;
  }
  out.push({ role, content: text });
}

function capMessages(out) {
  let sliced = out.slice(-MAX_MESSAGES);
  let total = sliced.reduce((n, m) => n + (m.content?.length || 0), 0);
  while (total > MAX_CHARS && sliced.length > 1) {
    sliced.shift();
    total = sliced.reduce((n, m) => n + (m.content?.length || 0), 0);
  }
  return sliced;
}

// --- LaCLI own sessions ------------------------------------------------------

function lacliSessions(cwd, dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const path = join(dir, f);
    const data = safeJson(safeRead(path));
    if (!data || !data.cwd || !Array.isArray(data.messages)) continue;
    if (!data.messages.length && !data.transcript?.length) continue; // never used
    const rel = scorePath(cwd, data.cwd);
    if (rel < 0) continue;
    out.push({
      source: 'lacli',
      id: data.id || f.replace(/\.json$/, ''),
      title: `LaCLI ${data.cwd}`,
      cwd: data.cwd,
      updated: data.updated || toISO(safeStat(path)?.mtimeMs),
      path,
      relevance: rel,
      load: async () => ({
        messages: data.messages,
        transcript: data.transcript || [],
        usage: data.usage || { prompt: 0, completion: 0 },
        id: data.id || f.replace(/\.json$/, ''),
      }),
    });
  }
  return out;
}

// --- Claude Code JSONL -------------------------------------------------------

function extractClaudeText(content) {
  if (typeof content === 'string') return cleanText(content);
  if (!Array.isArray(content)) return '';
  return content
    .filter((x) => x && typeof x === 'object' && (x.type === 'text' || x.type === 'output_text'))
    .map((x) => cleanText(x.text || ''))
    .filter(Boolean)
    .join('\n');
}

function cwdFromClaudeProject(dirName) {
  if (!dirName.startsWith('-')) return null;
  const decoded = dirName.slice(1).split('-').join(sep);
  return decoded.startsWith(sep) ? resolve(decoded) : null;
}

function claudeSessions(cwd, home) {
  const root = join(home, '.claude', 'projects');
  if (!existsSync(root)) return [];
  const out = [];
  for (const dirName of readdirSync(root)) {
    const dir = join(root, dirName);
    if (!safeStat(dir)?.isDirectory()) continue;
    const dirCwd = cwdFromClaudeProject(dirName);
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.jsonl'))) {
      const path = join(dir, f);
      const st = safeStat(path);
      if (!st) continue;
      // Claude transcripts can be hundreds of MB; inspect only the head for
      // cwd/title and use mtime as the freshness signal.
      const head = readHead(path, 256_000);
      if (!head) continue;
      let bestCwd = null;
      let firstUser = null;
      for (const line of head.split('\n')) {
        const obj = safeJson(line);
        if (!obj || typeof obj !== 'object') continue;
        if (obj.cwd && (bestCwd == null || obj.type === 'user')) bestCwd = obj.cwd;
        if (obj.type === 'user' && !firstUser && typeof obj.message?.content === 'string') {
          firstUser = cleanText(obj.message.content, 160);
        }
        if (bestCwd && firstUser) break;
      }
      bestCwd ||= dirCwd;
      if (!bestCwd || scorePath(cwd, bestCwd) < 0) continue;
      // Only include sessions with actual conversation content
      if (!firstUser) continue;
      const fileUpdated = toISO(st.mtimeMs);
      out.push({
        source: 'claude',
        id: f.replace(/\.jsonl$/, ''),
        title: firstUser,
        cwd: bestCwd,
        updated: fileUpdated,
        path,
        relevance: scorePath(cwd, bestCwd),
        load: async () => {
          const messages = [];
          for (const line of (readTail(path, 512_000) || '').split('\n')) {
            const obj = safeJson(line);
            if (!obj) continue;
            if (obj.type !== 'user' && obj.type !== 'assistant') continue;
            if (obj.isSidechain) continue;
            const text = extractClaudeText(obj.message?.content);
            if (!text) continue;
            // Skip Claude Code local command wrappers / tool results.
            if (text.startsWith('<local-command-') || text.startsWith('<command-name>')) continue;
            pushMsg(messages, obj.type, text);
          }
          return { messages: capMessages(messages), transcript: [], usage: {} };
        },
      });
    }
  }
  return out;
}

// --- Vibe unified session logs ----------------------------------------------

function vibeText(content) {
  if (typeof content === 'string') return cleanText(content);
  if (!Array.isArray(content)) return '';
  return content
    .map((x) => {
      if (typeof x === 'string') return cleanText(x);
      if (x && typeof x === 'object') {
        if (x.type === 'text') return cleanText(x.text || '');
        if (x.type === 'json') return ''; // tool call, not prose
        if (x.type === 'reasoning') return '';
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function vibeSessions(cwd, home) {
  const root = join(home, '.vibe', 'logs', 'session', 'unified');
  if (!existsSync(root)) return [];
  const out = [];
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    if (!safeStat(dir)?.isDirectory()) continue;
    const meta = safeJson(safeRead(join(dir, 'meta.json')));
    if (!meta) continue;
    const target = meta.environment?.working_directory || meta.origin_directory;
    if (!target || scorePath(cwd, target) < 0) continue;
    const summary = safeJson(safeRead(join(dir, 'listing-summary.json')));
    const updated = parseTime(meta.end_time || summary?.entry?.session?.updatedAt)
      || toISO(safeStat(join(dir, 'meta.json'))?.mtimeMs);
    out.push({
      source: 'vibe',
      id: name,
      title: meta.title || summary?.entry?.session?.preview || `Vibe ${target}`,
      cwd: target,
      updated,
      path: dir,
      relevance: scorePath(cwd, target),
      load: async () => {
        const chunksDir = join(dir, 'chunks');
        if (!existsSync(chunksDir)) return { messages: [], transcript: [], usage: {} };
        const entries = [];
        for (const f of readdirSync(chunksDir).filter((x) => x.endsWith('.json'))) {
          const arr = safeJson(safeRead(join(chunksDir, f)));
          if (Array.isArray(arr)) entries.push(...arr);
        }
        // Chunk order is arbitrary; sort by turn_index then createdAt.
        entries.sort((a, b) => (a.turn_index ?? 0) - (b.turn_index ?? 0)
          || (a.createdAt || 0) - (b.createdAt || 0));
        const messages = [];
        for (const e of entries) {
          if (!e || typeof e !== 'object') continue;
          const m = e.message;
          if (!m || typeof m !== 'object') continue;
          if (m.role !== 'user' && m.role !== 'assistant') continue;
          const text = vibeText(m.content);
          if (!text) continue;
          pushMsg(messages, m.role, text);
        }
        return { messages: capMessages(messages), transcript: [], usage: {} };
      },
    });
  }
  return out;
}

// --- OpenCode (SQLite) -------------------------------------------------------

async function sqliteJson(dbPath, sql) {
  // Prefer sqlite3 -json, then Python stdlib. Both are read-only.
  try {
    const { stdout } = await execFileAsync('sqlite3', ['-readonly', '-json', dbPath, sql], {
      timeout: 20_000, maxBuffer: 8 * 1024 * 1024,
    });
    return safeJson(stdout.trim() || '[]') || [];
  } catch {
    const py = `
import json,sqlite3,sys
con=sqlite3.connect('file:'+sys.argv[1].replace("'","''")+'?mode=ro',uri=True)
cur=con.cursor()
cur.execute(sys.argv[2])
cols=[d[0] for d in cur.description]
print(json.dumps([dict(zip(cols,r)) for r in cur.fetchall()]))
`;
    const { stdout } = await execFileAsync('python3', ['-c', py, dbPath, sql], {
      timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
    });
    return safeJson(stdout.trim() || '[]') || [];
  }
}

function opencodeText(data) {
  if (!data || typeof data !== 'object') return '';
  const out = [];
  if (typeof data.text === 'string') out.push(cleanText(data.text));
  if (Array.isArray(data.content)) {
    for (const p of data.content) {
      if (p && p.type === 'text') out.push(cleanText(p.text || ''));
    }
  }
  return out.filter(Boolean).join('\n');
}

async function opencodeSessions(cwd, home) {
  const db = join(home, '.local', 'share', 'opencode', 'opencode.db');
  if (!existsSync(db)) return [];
  let rows;
  try {
    rows = await sqliteJson(db, `SELECT id, directory, title, time_updated, time_created
      FROM session_v2 ORDER BY time_updated DESC LIMIT 2000`);
  } catch { return []; }
  const out = [];
  for (const r of rows) {
    if (!r.directory || scorePath(cwd, r.directory) < 0) continue;
    out.push({
      source: 'opencode',
      id: r.id,
      title: r.title || `OpenCode ${r.directory}`,
      cwd: r.directory,
      updated: toISO(r.time_updated || r.time_created),
      path: db,
      relevance: scorePath(cwd, r.directory),
      _timeUpdated: r.time_updated || 0,
      load: async () => {
        const sid = String(r.id).replace(/'/g, "''");
        // Recent OpenCode stores assistant prose in session_part rows; older
        // messages carry it directly in session_message.data.
        const msgs = await sqliteJson(db, `SELECT sm.type, sm.seq, sm.id, sm.data,
            (SELECT group_concat(sp.data, char(30)) FROM session_part sp
              WHERE sp.message_id = sm.id AND sp.type = 'text'
              ORDER BY sp.ordinal ASC) AS parts
          FROM session_message sm
          WHERE sm.session_id = '${sid}' AND sm.type IN ('user','assistant')
          ORDER BY sm.seq ASC`);
        const messages = [];
        for (const m of msgs) {
          const d = safeJson(m.data);
          const texts = [opencodeText(d)];
          if (m.parts) {
            for (const raw of String(m.parts).split('\x1e')) {
              const p = safeJson(raw);
              if (p?.type === 'text') texts.push(cleanText(p.text || ''));
            }
          }
          const text = texts.filter(Boolean).join('\n');
          if (!text) continue;
          pushMsg(messages, m.type, text);
        }
        return { messages: capMessages(messages), transcript: [], usage: {} };
      },
    });
  }
  return out;
}

// --- Goose sessions ----------------------------------------------------------

function gooseContentText(content) {
  if (typeof content === 'string') return cleanText(content);
  if (Array.isArray(content)) {
    return content.map(gooseContentText).filter(Boolean).join('\n');
  }
  if (!content || typeof content !== 'object') return '';
  if (content.type === 'text' || content.type === 'Text') return cleanText(content.text || '');
  if (content.text && typeof content.text === 'string') return cleanText(content.text);
  if (content.Text && typeof content.Text.text === 'string') return cleanText(content.Text.text);
  return '';
}

async function gooseSessions(cwd, home) {
  const out = [];
  const dataDirs = [join(home, '.local', 'share')];
  if (process.env.XDG_DATA_HOME && sameOrUnder(home, process.env.XDG_DATA_HOME)) {
    // Accept an XDG override only when it lives inside the probed home.
    dataDirs.push(process.env.XDG_DATA_HOME);
  }
  const dbs = [...new Set(dataDirs.map((d) => join(d, 'goose', 'sessions', 'sessions.db')))];
  for (const db of dbs) {
    if (!existsSync(db)) continue;
    let rows;
    try {
      rows = await sqliteJson(db, `SELECT id, name, description, working_dir, updated_at, created_at
        FROM sessions ORDER BY updated_at DESC LIMIT 1000`);
    } catch { rows = []; }
    for (const r of rows) {
      if (!r.working_dir || scorePath(cwd, r.working_dir) < 0) continue;
      out.push({
        source: 'goose',
        id: r.id,
        title: r.name || r.description || `Goose ${r.working_dir}`,
        cwd: r.working_dir,
        updated: parseTime(r.updated_at || r.created_at) || toISO(safeStat(db)?.mtimeMs),
        path: db,
        relevance: scorePath(cwd, r.working_dir),
        load: async () => {
          const sid = String(r.id).replace(/'/g, "''");
          const msgs = await sqliteJson(db, `SELECT role, content_json FROM messages
            WHERE session_id = '${sid}' ORDER BY created_timestamp ASC, id ASC`);
          const messages = [];
          for (const m of msgs) {
            if (m.role !== 'user' && m.role !== 'assistant') continue;
            pushMsg(messages, m.role, gooseContentText(safeJson(m.content_json)));
          }
          return { messages: capMessages(messages), transcript: [], usage: {} };
        },
      });
    }
  }
  // Also accept standalone goose session exports.
  const roots = [
    ...dataDirs.map((d) => join(d, 'goose', 'sessions')),
    join(home, '.config', 'goose', 'sessions'),
    join(home, '.goose', 'sessions'),
  ];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const f of readdirSync(root).filter((x) => /\.(json|jsonl|md)$/.test(x))) {
      const path = join(root, f);
      const raw = safeRead(path);
      if (!raw) continue;
      const st = safeStat(path);
      const obj = f.endsWith('.json') ? safeJson(raw)
        : safeJson(raw.split('\n').find((l) => l.trim()) || '') || null;
      const target = obj?.metadata?.cwd || obj?.cwd || obj?.working_directory
        || obj?.working_dir || ((f.endsWith('.md') || f.endsWith('.jsonl')) ? cwd : null);
      if (!target || scorePath(cwd, target) < 0) continue;
      out.push({
        source: 'goose',
        id: obj?.id || f.replace(/\.(json|jsonl|md)$/, ''),
        title: obj?.title || obj?.name || `Goose ${f}`,
        cwd: target,
        updated: parseTime(obj?.updated_at || obj?.updatedAt) || toISO(st?.mtimeMs),
        path,
        relevance: scorePath(cwd, target),
        load: async () => {
          const messages = [];
          if (f.endsWith('.jsonl')) {
            for (const line of raw.split('\n')) {
              const e = safeJson(line);
              const role = e?.role || e?.message?.role;
              if (role !== 'user' && role !== 'assistant') continue;
              pushMsg(messages, role, gooseContentText(e?.content ?? e?.message?.content ?? e?.text));
            }
          } else if (f.endsWith('.json')) {
            const list = Array.isArray(obj) ? obj : (obj?.messages || obj?.conversation || []);
            for (const e of list) {
              const role = e?.role;
              if (role !== 'user' && role !== 'assistant') continue;
              pushMsg(messages, role, gooseContentText(e?.content ?? e?.text));
            }
          } else {
            let role = 'assistant';
            for (const line of raw.split('\n')) {
              if (/^#{1,3}\s*(user|assistant)\b/i.test(line)) {
                role = /user/i.test(line) ? 'user' : 'assistant';
                continue;
              }
              if (line.startsWith('> ')) {
                pushMsg(messages, 'user', line.slice(2));
                role = 'assistant';
              } else if (line.trim()) {
                pushMsg(messages, role, line);
              }
            }
          }
          return { messages: capMessages(messages), transcript: [], usage: {} };
        },
      });
    }
  }
  return out;
}

// --- Aider chat history ------------------------------------------------------

function aiderSessions(cwd, home) {
  const files = [
    join(cwd, '.aider.chat.history.md'),
    join(cwd, '.aider.input.history'),
    join(home, '.aider.chat.history.md'),
    join(home, '.aider', 'chat_history.md'),
  ];
  const out = [];
  for (const path of files) {
    if (!existsSync(path)) continue;
    const st = safeStat(path);
    if (!st) continue;
    const local = sameOrUnder(cwd, path);
    out.push({
      source: 'aider',
      id: path,
      title: `Aider ${path}`,
      cwd: local ? cwd : home,
      updated: toISO(st.mtimeMs),
      path,
      relevance: local ? 2 : 0,
      load: async () => {
        const raw = safeRead(path) || '';
        const messages = [];
        if (path.endsWith('.input.history')) {
          // One prompt per line.
          for (const line of raw.split('\n')) {
            const t = cleanText(line);
            if (t) pushMsg(messages, 'user', t);
          }
        } else {
          let role = 'assistant';
          for (const line of raw.split('\n')) {
            if (/^#{1,3}\s*(user|assistant|assistant revisions)/i.test(line)) {
              role = /^#{1,3}\s*user/i.test(line) ? 'user' : 'assistant';
              continue;
            }
            if (line.startsWith('> ')) {
              pushMsg(messages, 'user', line.slice(2));
              role = 'assistant';
            } else if (line.trim()) {
              pushMsg(messages, role, line);
            }
          }
        }
        return { messages: capMessages(messages), transcript: [], usage: {} };
      },
    });
  }
  return out;
}

/**
 * Discover all previous agent sessions relevant to `cwd`, evaluating
 * freshness + relevance. Returns sorted newest-first.
 */
export async function discoverSessions(
  cwd = process.cwd(),
  sessionsDir = join(homedir(), '.local', 'share', 'lacli', 'sessions'),
  home = homedir(),
) {
  const lists = await Promise.allSettled([
    Promise.resolve(lacliSessions(cwd, sessionsDir)),
    Promise.resolve(claudeSessions(cwd, home)),
    Promise.resolve(vibeSessions(cwd, home)),
    opencodeSessions(cwd, home),
    gooseSessions(cwd, home),
    Promise.resolve(aiderSessions(cwd, home)),
  ]);
  const all = [];
  for (const r of lists) if (r.status === 'fulfilled') all.push(...r.value);
  // Newest first; prefer exact cwd matches when timestamps are close.
  all.sort((a, b) => (b.updated || '').localeCompare(a.updated || '')
    || (b.relevance ?? 0) - (a.relevance ?? 0));
  return all;
}

/** The newest session that can be loaded and has messages, as
 *  { candidate, data }, or null. `filter` is a source or a part of the id. */
export async function firstSession(candidates, filter = '') {
  const wanted = String(filter || '').trim().toLowerCase();
  for (const candidate of candidates) {
    if (wanted && candidate.source !== wanted && !String(candidate.id).toLowerCase().includes(wanted)) continue;
    try {
      const data = await candidate.load();
      if (data.messages?.length) return { candidate, data };
    } catch { /* try the next one */ }
  }
  return null;
}
