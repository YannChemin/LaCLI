import { readFileSync, realpathSync, writeFileSync, existsSync, statSync, readdirSync, mkdirSync, mkdtempSync } from 'node:fs';
import { basename, join, resolve, relative, dirname, sep } from 'node:path';
import { tmpdir } from 'node:os';

import { withCheck } from './check.js';
import { JobManager, formatDuration, readLog } from './jobs.js';

const MAX_OUTPUT = 20_000;      // chars kept from any tool output
const MAX_READ_BYTES = 2 * 1024 * 1024;
let _mcpManager = null;

export function setMcpManager(mgr) { _mcpManager = mgr; }

function truncate(s, max = MAX_OUTPUT) {
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n… [truncated, ${s.length - max} chars omitted]`;
}

const OUTSIDE = 'Error: path escapes the working directory, and its folder is not open for writing (the user can open it with /writes add <folder>)';

/** Files may be changed in the launch folder and in folders the user opened. */
function writable(path, ctx) {
  return ctx.approved // the approval policy has already judged this very path
    || withinCwd(path, ctx.cwd)
    || (ctx.writeFolders || []).some((dir) => pathIsInsideDir(dir, path, ctx.cwd));
}

const WILL_TELL = 'You will get a message when it ends, so do not poll: do other useful work, or end your turn.';

// The app passes its own manager; a bare runTool() call gets a private one.
let _ownJobs = null;
function jobsOf(ctx) {
  return ctx.jobs || (_ownJobs ??= new JobManager({ dir: mkdtempSync(join(tmpdir(), 'lacli-jobs-')) }));
}

function exitLine(jobs, job) {
  if (job.stopped || job.error) return jobs.describe(job);
  return job.signal ? `killed by ${job.signal}` : `exit ${job.code}`;
}

function jobReport(jobs, id) {
  const job = jobs.get(id);
  if (!job) return `Error: no job ${id}. Known jobs: ${jobs.list().map((j) => j.id).join(', ') || 'none'}`;
  if (job.ended) job.reported = true; // the model has the result now
  return `job ${job.id} — ${jobs.describe(job)}\n$ ${job.command}\n${readLog(job.log, MAX_OUTPUT).text}`;
}

function withinCwd(p, cwd) {
  return pathIsInsideDir('.', p, cwd);
}

const checkOptions = (ctx) => ({ checks: ctx.editChecks, signal: ctx.signal, cwd: ctx.cwd });

/** The text of a file, or null when it is not UTF-8: writing it back would
 *  destroy every character that could not be read. */
function readExact(file) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file)); } catch (err) {
    if (err instanceof TypeError) return null;
    throw err;
  }
}

/** Replace the one place where `before` occurs. Nothing in `after` has a special
 *  meaning. Line endings follow the file: the model writes \n, and a Windows
 *  file keeps its \r\n. Returns { text } or { error }. */
export function replaceOnce(content, before, after) {
  if (!before) return { error: 'old_string is empty; use write to create a file or replace all of it' };
  if (before === after) return { error: 'old_string and new_string are the same' };
  const places = (text, part) => {
    const at = [];
    for (let i = text.indexOf(part); i >= 0; i = text.indexOf(part, i + part.length)) at.push([i, i + part.length]);
    return at;
  };
  let found = places(content, before);
  let insert = after;
  const windows = (content.match(/\r\n/g) || []).length;
  // A \r in the request is meant literally, if it is found like that.
  if (windows && !(found.length && /\r/.test(before + after))) {
    const unix = (s) => s.replace(/\r\n/g, '\n');
    if (!found.length) {
      // Search with \n everywhere, then go back to the positions in the file.
      const starts = [];
      let text = '';
      for (let i = 0; i < content.length; i++) {
        if (content[i] === '\r' && content[i + 1] === '\n') continue;
        starts.push(text.length && content[i] === '\n' && content[i - 1] === '\r' ? i - 1 : i);
        text += content[i];
      }
      starts.push(content.length);
      found = places(text, unix(before)).map(([a, b]) => [starts[a], starts[b]]);
    }
    if (found.length === 1) {
      const region = content.slice(...found[0]);
      const sample = region.includes('\n') ? region : content;
      const crlf = (sample.match(/\r\n/g) || []).length * 2 > (sample.match(/\n/g) || []).length;
      insert = crlf ? unix(after).replace(/\n/g, '\r\n') : unix(after);
    }
  }
  if (!found.length) return { error: 'old_string not found' };
  if (found.length > 1) return { error: `old_string occurs ${found.length} times; make it unique` };
  const [[from, to]] = found;
  const text = content.slice(0, from) + insert + content.slice(to);
  return text === content ? { error: 'this edit changes nothing' } : { text };
}

// --- tool implementations ----------------------------------------------------

const tools = {
  read: {
    name: 'read',
    description: 'Read a text file. Returns content with line numbers, up to about 20000 characters; use offset and limit to read on in a longer file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the working directory' },
        offset: { type: 'number', description: 'First line to return, counted from 1' },
        limit: { type: 'number', description: 'Number of lines to return' },
      },
      required: ['path'],
    },
    async run(args, ctx) {
      const p = resolve(ctx.cwd, args.path);
      if (!existsSync(p)) return `Error: no such file: ${args.path}`;
      const st = statSync(p);
      if (st.isDirectory()) return `Error: ${args.path} is a directory`;
      if (st.size > MAX_READ_BYTES) return `Error: file too large (${st.size} bytes)`;
      const content = readFileSync(p, 'utf8');
      const lines = content.split(/\r?\n/);
      const from = Math.max(0, Math.floor(Number(args.offset) || 1) - 1);
      const to = Number(args.limit) > 0 ? Math.min(lines.length, from + Math.floor(Number(args.limit))) : lines.length;
      if (from >= lines.length) return `Error: ${args.path} has only ${lines.length} lines`;
      let out = '';
      let at = from;
      for (; at < to; at++) {
        const line = `${String(at + 1).padStart(5, ' ')}| ${lines[at]}\n`;
        if (out && out.length + line.length > MAX_OUTPUT) break;
        out += line.length > MAX_OUTPUT ? `${line.slice(0, MAX_OUTPUT)}… [line cut]\n` : line;
      }
      return at < lines.length ? `${out}… [lines ${from + 1}-${at} of ${lines.length}; read on with offset ${at + 1}]` : out.slice(0, -1);
    },
  },

  write: {
    name: 'write',
    description: 'Write content to a file, creating parent directories. Overwrites existing files.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the working directory' },
        content: { type: 'string', description: 'Full file content' },
      },
      required: ['path', 'content'],
    },
    async run(args, ctx) {
      if (!writable(args.path, ctx)) return OUTSIDE;
      const p = resolve(ctx.cwd, args.path);
      mkdirSync(dirname(p), { recursive: true });
      const note = await withCheck(p, checkOptions(ctx), () => writeFileSync(p, args.content, 'utf8'));
      return `Wrote ${args.content.length} chars to ${args.path}${note}`;
    },
  },

  edit: {
    name: 'edit',
    description: 'Replace an exact string in a file with new text. The old_string must match exactly once.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the working directory' },
        old_string: { type: 'string', description: 'Exact text to replace (must be unique)' },
        new_string: { type: 'string', description: 'Replacement text' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
    async run(args, ctx) {
      if (!writable(args.path, ctx)) return OUTSIDE;
      const p = resolve(ctx.cwd, args.path);
      if (!existsSync(p)) return `Error: no such file: ${args.path}`;
      const content = readExact(p);
      if (content === null) return `Error: ${args.path} is not UTF-8 text, so editing it here would damage it`;
      const { text, error } = replaceOnce(content, String(args.old_string ?? ''), String(args.new_string ?? ''));
      if (error) return `Error: ${error} (${args.path})`;
      const note = await withCheck(p, checkOptions(ctx), () => writeFileSync(p, text, 'utf8'));
      return `Edited ${args.path}${note}`;
    },
  },

  bash: {
    name: 'bash',
    description: 'Run a shell command in the working directory. Returns its output. '
      + 'A command still running after timeout_ms is not killed: it continues as a numbered background job. '
      + 'Set background to true for anything expected to take over a minute (builds, downloads, long tests), instead of using & or nohup. '
      + 'You are told automatically when a background job ends.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run' },
        timeout_ms: { type: 'number', description: 'How long to wait for the result before the command moves to the background (default 30000, max 120000)' },
        background: { type: 'boolean', description: 'Start it as a background job and return at once' },
      },
      required: ['command'],
    },
    async run(args, ctx) {
      const jobs = jobsOf(ctx);
      const job = jobs.start(String(args.command ?? ''), { cwd: ctx.cwd, goal: ctx.goal, epoch: ctx.epoch });
      const head = `$ ${args.command}\n`;
      if (args.background) {
        jobs.toBackground(job);
        return `${head}Started as background job ${job.id} (log: ${job.log}). ${WILL_TELL}`;
      }
      const wait = Math.min(Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : 30_000, 120_000);
      const why = await jobs.wait(job, wait, ctx.signal);
      if (why === 'aborted') {
        await jobs.kill(job, 'user');
        const { text } = readLog(job.log, MAX_OUTPUT);
        jobs.discard(job);
        return `${head}Interrupted by the user.\n${text}`;
      }
      if (why !== 'ended') {
        jobs.toBackground(job);
        const { text } = readLog(job.log, MAX_OUTPUT);
        const what = why === 'timeout'
          ? `Still running after ${formatDuration(wait)}, so it continues as background job ${job.id}`
          : `The shell exited with ${job.code}, but processes it started are still running: they are background job ${job.id}`;
        return `${head}${what} (log: ${job.log}). ${WILL_TELL}\n--- output so far ---\n${text}`;
      }
      const { text, omitted } = readLog(job.log, MAX_OUTPUT);
      if (!omitted) jobs.discard(job);
      return head + (job.code === 0 && !job.stopped ? '' : `${exitLine(jobs, job)}\n`) + text;
    },
  },

  job_output: {
    name: 'job_output',
    description: 'Show the state and output of a background job, or list all jobs when no number is given. Do not poll with it: you are told when a job ends.',
    parameters: {
      type: 'object',
      properties: { job: { type: 'number', description: 'Job number' } },
      required: [],
    },
    async run(args, ctx) {
      const jobs = jobsOf(ctx);
      if (args.job == null) {
        return jobs.list().map((j) => `job ${j.id} — ${jobs.describe(j)} — ${j.command}`).join('\n') || 'No background jobs.';
      }
      return jobReport(jobs, args.job);
    },
  },

  job_wait: {
    name: 'job_wait',
    description: 'Wait for a background job when you can do nothing useful without its result and it should end soon. Otherwise carry on, or end your turn: you are told when it ends.',
    parameters: {
      type: 'object',
      properties: {
        job: { type: 'number', description: 'Job number' },
        timeout_ms: { type: 'number', description: 'Longest wait in milliseconds (default 60000, max 600000)' },
      },
      required: ['job'],
    },
    async run(args, ctx) {
      const jobs = jobsOf(ctx);
      const job = jobs.get(args.job);
      if (job) {
        const ms = Math.min(Number(args.timeout_ms) > 0 ? Number(args.timeout_ms) : 60_000, 600_000);
        await jobs.wait(job, ms, ctx.signal);
      }
      return jobReport(jobs, args.job);
    },
  },

  job_kill: {
    name: 'job_kill',
    description: 'Stop a background job and everything it started.',
    parameters: {
      type: 'object',
      properties: { job: { type: 'number', description: 'Job number' } },
      required: ['job'],
    },
    async run(args, ctx) {
      const jobs = jobsOf(ctx);
      const job = jobs.get(args.job);
      if (job) await jobs.kill(job, 'agent');
      return jobReport(jobs, args.job);
    },
  },

  glob: {
    name: 'glob',
    description: 'Find files matching a glob pattern (e.g. "**/*.js"). Returns matching paths.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern' },
      },
      required: ['pattern'],
    },
    async run(args, ctx) {
      // Lightweight recursive matcher without deps.
      const regex = globToRegExp(args.pattern);
      const out = [];
      const walk = (dir, depth) => {
        if (depth > 8 || out.length > 500) return;
        let entries;
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (e.name === 'node_modules' || e.name === '.git') continue;
          const full = join(dir, e.name);
          const rel = relative(ctx.cwd, full);
          if (e.isDirectory()) walk(full, depth + 1);
          else if (regex.test(rel)) out.push(rel);
        }
      };
      walk(ctx.cwd, 0);
      out.sort();
      return truncate(out.length ? out.join('\n') : 'No matches.');
    },
  },

  grep: {
    name: 'grep',
    description: 'Search file contents for a regex pattern. Returns matching lines with file:line.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression' },
        path: { type: 'string', description: 'Directory or file to search (default: working directory)' },
      },
      required: ['pattern'],
    },
    async run(args, ctx) {
      const target = args.path ? resolve(ctx.cwd, args.path) : ctx.cwd;
      let re;
      try { re = new RegExp(args.pattern, 'g'); } catch (e) { return `Error: bad regex: ${e.message}`; }
      const out = [];
      const walk = (dir, depth) => {
        if (depth > 8 || out.length > 300) return;
        let entries;
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (e.name === 'node_modules' || e.name === '.git') continue;
          const full = join(dir, e.name);
          if (e.isDirectory()) { walk(full, depth + 1); continue; }
          let content;
          try {
            if (statSync(full).size > MAX_READ_BYTES) continue;
            content = readFileSync(full, 'utf8');
          } catch { continue; }
          const lines = content.split('\n');
          lines.forEach((line, i) => {
            re.lastIndex = 0;
            if (re.test(line) && out.length < 300) {
              out.push(`${relative(ctx.cwd, full)}:${i + 1}: ${line.slice(0, 200)}`);
            }
          });
        }
      };
      if (existsSync(target) && statSync(target).isFile()) {
        const content = readFileSync(target, 'utf8');
        content.split('\n').forEach((line, i) => {
          re.lastIndex = 0;
          if (re.test(line)) out.push(`${relative(ctx.cwd, target)}:${i + 1}: ${line.slice(0, 200)}`);
        });
      } else {
        walk(target, 0);
      }
      return truncate(out.length ? out.join('\n') : 'No matches.');
    },
  },

  // --- MCP bridge tools -----------------------------------------------------

  mcp_servers: {
    name: 'mcp_servers',
    description: 'List configured MCP tool servers (grassgis, debtool, geovision, xerj, ...) and whether they are available.',
    parameters: { type: 'object', properties: {}, required: [] },
    async run() {
      if (!_mcpManager) return 'Error: MCP manager not initialized';
      const servers = await _mcpManager.listServers();
      return truncate(servers.map((s) => {
        const st = s.available ? (s.connected ? 'connected' : 'available') : 'unavailable';
        return `- ${s.name} [${st}] ${s.note || ''}${s.command ? `\n  command: ${s.command}` : ''}${s.error ? `\n  error: ${s.error}` : ''}`;
      }).join('\n') || '(no MCP servers configured)');
    },
  },

  mcp_tools: {
    name: 'mcp_tools',
    description: 'List tools exposed by an MCP server. Call this before using mcp_call to see tool names and input schemas.',
    parameters: {
      type: 'object',
      properties: {
        server: { type: 'string', description: 'Server name: grassgis, debtool, geovision, or xerj' },
      },
      required: ['server'],
    },
    async run(args) {
      if (!_mcpManager) return 'Error: MCP manager not initialized';
      try {
        const tools = await _mcpManager.listTools(args.server);
        return truncate(tools.map((t) => {
          const schema = t.inputSchema ? JSON.stringify(t.inputSchema) : '';
          return `- ${t.name}: ${t.description || ''}${schema ? `\n  schema: ${schema}` : ''}`;
        }).join('\n') || `(no tools from ${args.server})`);
      } catch (e) {
        return `Error listing tools for ${args.server}: ${e.message}`;
      }
    },
  },

  mcp_call: {
    name: 'mcp_call',
    description: 'Call a tool on an MCP server (grassgis, debtool, geovision, xerj). Use mcp_tools first to discover tool names and arguments. Read-only knowledge/search tools are safe to use freely.',
    parameters: {
      type: 'object',
      properties: {
        server: { type: 'string', description: 'Server name: grassgis, debtool, geovision, or xerj' },
        tool: { type: 'string', description: 'Tool name on that server (from mcp_tools)' },
        arguments: { type: 'object', description: 'Arguments object for the tool (matches its input schema)' },
      },
      required: ['server', 'tool'],
    },
    async run(args) {
      if (!_mcpManager) return 'Error: MCP manager not initialized';
      try {
        const res = await _mcpManager.callTool(args.server, args.tool, args.arguments || {});
        return truncate(typeof res === 'string' ? res : JSON.stringify(res, null, 2));
      } catch (e) {
        return `Error calling ${args.server}.${args.tool}: ${e.message}`;
      }
    },
  },
};

export function globToRegExp(pattern) {
  let src = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0000')   // placeholder for **/
    .replace(/\*\*/g, '\u0001')     // ** (match across dirs)
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '(?:[^/]+/)*')
    .replace(/\u0001/g, '.*');
  return new RegExp(`^${src}$`);
}

/** True when `path` is `dir` itself or lives under it. Both sides are resolved
 *  the same way `edit`/`write` resolve their target (tools.js exec), so the
 *  answer is about the real file rather than the string the model typed — a
 *  `..` that climbs out, or an absolute path that never lived inside, is seen
 *  for what it is. */
export function pathIsInsideDir(dir, path, cwd = process.cwd()) {
  const base = realPath(resolve(cwd, String(dir || '.')));
  const target = realPath(resolve(cwd, String(path || '')));
  const rel = relative(base, target);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..');
}

/** Where an absolute path really leads: a link inside the project may point
 *  out of it. The part that does not exist yet is kept as it is. */
export function realPath(path) {
  for (let dir = path, rest = ''; ; rest = join(basename(dir), rest), dir = dirname(dir)) {
    try { return join(realpathSync(dir), rest).replace(/(.)\/$/, '$1'); } catch { /* not there yet: try its parent */ }
    if (dirname(dir) === dir) return path;
  }
}

export const TOOL_DEFS = Object.values(tools).map((t) => ({
  name: t.name,
  description: t.description,
  parameters: t.parameters,
}));

export async function runTool(name, argsJson, ctx) {
  const tool = tools[name];
  if (!tool) return `Error: unknown tool "${name}"`;
  let args;
  try { args = JSON.parse(argsJson || '{}'); } catch { return `Error: invalid JSON arguments`; }
  try {
    return await tool.run(args, ctx);
  } catch (err) {
    return `Error: ${err.message}`;
  }
}