import { readFileSync, writeFileSync, existsSync, statSync, readdirSync, mkdirSync } from 'node:fs';
import { join, resolve, relative, dirname, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_OUTPUT = 20_000;      // chars kept from any tool output
const MAX_READ_BYTES = 2 * 1024 * 1024;
let _mcpManager = null;

export function setMcpManager(mgr) { _mcpManager = mgr; }

function truncate(s, max = MAX_OUTPUT) {
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n… [truncated, ${s.length - max} chars omitted]`;
}

function withinCwd(p, cwd) {
  const abs = resolve(cwd, p);
  const rel = relative(cwd, abs);
  return !rel.startsWith('..') && !resolve(abs).startsWith('/..');
}

// --- tool implementations ----------------------------------------------------

const tools = {
  read: {
    name: 'read',
    description: 'Read a text file from the working directory. Returns content with line numbers.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the working directory' },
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
      const lines = content.split('\n');
      const numbered = lines.map((l, i) => `${String(i + 1).padStart(5, ' ')}| ${l}`).join('\n');
      return truncate(numbered);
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
      if (!withinCwd(args.path, ctx.cwd)) return 'Error: path escapes the working directory';
      const p = resolve(ctx.cwd, args.path);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, args.content, 'utf8');
      return `Wrote ${args.content.length} chars to ${args.path}`;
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
      if (!withinCwd(args.path, ctx.cwd)) return 'Error: path escapes the working directory';
      const p = resolve(ctx.cwd, args.path);
      if (!existsSync(p)) return `Error: no such file: ${args.path}`;
      const content = readFileSync(p, 'utf8');
      const count = content.split(args.old_string).length - 1;
      if (count === 0) return `Error: old_string not found in ${args.path}`;
      if (count > 1) return `Error: old_string occurs ${count} times; make it unique`;
      writeFileSync(p, content.replace(args.old_string, args.new_string), 'utf8');
      return `Edited ${args.path}`;
    },
  },

  bash: {
    name: 'bash',
    description: 'Run a shell command in the working directory. Returns stdout+stderr. Long-running commands should be avoided.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run' },
        timeout_ms: { type: 'number', description: 'Timeout in milliseconds (default 30000, max 120000)' },
      },
      required: ['command'],
    },
    async run(args, ctx) {
      const timeout = Math.min(args.timeout_ms || 30_000, 120_000);
      try {
        const { stdout, stderr } = await execFileAsync('bash', ['-c', args.command], {
          cwd: ctx.cwd,
          timeout,
          maxBuffer: 4 * 1024 * 1024,
          env: { ...process.env, PAGER: 'cat' },
        });
        return truncate(`$ ${args.command}\n${stdout}${stderr ? `\n--- stderr ---\n${stderr}` : ''}`);
      } catch (err) {
        const out = `${err.stdout || ''}${err.stderr || ''}`;
        return truncate(`$ ${args.command}\nexit ${err.code ?? '?'}\n${out}`);
      }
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
  const base = resolve(cwd, String(dir || '.'));
  const target = resolve(cwd, String(path || ''));
  const rel = relative(base, target);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..');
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