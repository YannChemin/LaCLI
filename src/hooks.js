// ---------------------------------------------------------------------------
// Hooks: commands of the user that LaCLI runs at set moments (as in goose, with
// three moments instead of twelve).
//
//   before  a tool call: exit 0 lets it through, anything else refuses it
//   after   a tool call: what a failing one prints goes to the model
//   done    the agent has stopped and it is the user's turn
//
// They come from the user's own config and from nowhere else: a project must
// not be able to bring commands along. They run without a question, so a
// mistake in them is reported and never skipped over in silence.
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

import { runCommand } from './check.js';
import { match, requestFor } from './policy.js';
import { TOOL_DEFS } from './tools.js';

const MOMENTS = ['before', 'after', 'done'];
const FILE_TOOLS = new Set(['read', 'write', 'edit']);
const TOOLS = new Set([...TOOL_DEFS.map((d) => d.name), 'explore']);
const SECONDS = 60;
const MAX_REPORT = 4000;
const MAX_ENV = 100_000; // the system refuses a longer variable

/** The `hooks` setting as { hooks: { before, after, done }, errors }. */
export function readHooks(setting) {
  const hooks = { before: [], after: [], done: [] };
  const errors = [];
  if (setting === undefined || setting === null || setting === false) return { hooks, errors };
  if (typeof setting !== 'object' || Array.isArray(setting)) return { hooks, errors: ['"hooks" must be an object with "before", "after" or "done"'] };
  for (const [moment, list] of Object.entries(setting)) {
    if (!MOMENTS.includes(moment)) { errors.push(`"${moment}" is not one of ${MOMENTS.join(', ')}`); continue; }
    for (const [i, entry] of (Array.isArray(list) ? list : [list]).entries()) {
      const hook = typeof entry === 'string' ? { run: entry } : entry || {};
      const where = `${moment}[${i}]`;
      const known = moment === 'done' ? ['run', 'timeout'] : ['run', 'timeout', 'tool', 'match'];
      const odd = Object.keys(hook).filter((k) => !known.includes(k));
      const tools = hook.tool === undefined ? [] : [hook.tool].flat();
      const patterns = hook.match === undefined ? [] : [hook.match].flat();
      const wrong = tools.filter((t) => !TOOLS.has(t));
      if (typeof hook.run !== 'string' || !hook.run.trim()) errors.push(`${where} has no "run"`);
      else if (odd.length) errors.push(`${where}: "${odd.join('", "')}" is not known there`);
      else if (wrong.length) errors.push(`${where}: there is no tool ${wrong.map((t) => JSON.stringify(t)).join(', ')}`);
      else if (patterns.some((p) => typeof p !== 'string' || !p)) errors.push(`${where}: "match" must be text`);
      else if (hook.timeout !== undefined && !(Number(hook.timeout) > 0)) errors.push(`${where}: "timeout" must be a number of seconds`);
      else hooks[moment].push({ run: hook.run, tools, patterns, seconds: Number(hook.timeout) || SECONDS });
    }
  }
  return { hooks, errors };
}

const fileOf = (name, args, cwd) => (FILE_TOOLS.has(name) && args?.path
  ? resolve(cwd, String(args.path).replace(/^~(?=\/|$)/, homedir())) : '');

/** The hooks for a tool call. A pattern is compared with what a permission
 *  rule sees (each part of a command line, a path in the project, server:tool),
 *  with the whole command, and with the full path. */
export function hooksFor(list, name, args, cwd) {
  const fitting = (list || []).filter((h) => !h.tools.length || h.tools.includes(name));
  if (!fitting.some((h) => h.patterns.length)) return fitting;
  const things = [...requestFor(name, args || {}, cwd).resources, name === 'bash' ? String(args?.command ?? '') : '', fileOf(name, args, cwd)].filter(Boolean);
  return fitting.filter((h) => !h.patterns.length || h.patterns.some((p) => things.some((t) => match(t, p))));
}

async function runHook(hook, moment, { cwd, signal, name = '', args = {}, more = {} }) {
  const small = (text) => (text.length > MAX_ENV ? '' : text);
  const { code, out } = await runCommand(['sh', '-c', hook.run], {
    cwd, signal, ms: hook.seconds * 1000, leaves: true,
    input: JSON.stringify({ moment, cwd, ...(name ? { tool: name, args } : {}), ...more }),
    env: {
      LACLI_HOOK: moment, LACLI_TOOL: name, FILE: fileOf(name, args, cwd),
      COMMAND: small(name === 'bash' ? String(args?.command ?? '') : ''), LACLI_STATE: more.state || '',
    },
  });
  const text = out.trim();
  return {
    ok: code === 0,
    text: text.length > MAX_REPORT ? `${text.slice(0, MAX_REPORT)}\n… [more]` : text,
    why: code === null ? `it did not finish within ${hook.seconds} s` : `exit ${code}`,
  };
}

/** Why a hook refuses a tool call, or ''. The first refusal counts. */
export async function beforeTool(hooks, name, args, { cwd, signal }) {
  for (const hook of hooksFor(hooks?.before, name, args, cwd)) {
    const res = await runHook(hook, 'before', { cwd, signal, name, args });
    if (!res.ok) return res.text || `${res.why}: ${hook.run}`;
  }
  return '';
}

const bytes = (file) => { try { return readFileSync(file); } catch { return null; } };

/** Run what comes after a tool call. Returns a text for the model, and the
 *  commands that failed or changed the file for the screen. */
export async function afterTool(hooks, name, args, output, { cwd, signal }) {
  const list = hooksFor(hooks?.after, name, args, cwd);
  // No file was changed, or the command has only begun.
  if (!list.length || (FILE_TOOLS.has(name) && output.startsWith('Error')) || args?.background) return { text: '', lines: [] };
  const file = name === 'write' || name === 'edit' ? fileOf(name, args, cwd) : '';
  const lines = [];
  let text = '';
  const first = file && bytes(file);
  for (const hook of list) {
    if (signal?.aborted) break;
    const res = await runHook(hook, 'after', { cwd, signal, name, args, more: { output } });
    if (res.ok || signal?.aborted) continue;
    lines.push(`hook failed (${res.why}): ${hook.run}`);
    text += `\n\n[A hook of the user ran after this call and failed, ${res.why}: ${hook.run}]${res.text ? `\n${res.text}` : ''}`;
  }
  if (first) {
    const last = bytes(file);
    if (!last || !first.equals(last)) {
      lines.push('changed by a hook');
      text += '\n\n[A hook of the user, such as a formatter, changed this file after your change. Keep that, and read the file again before you edit it.]';
    }
  }
  return { text, lines };
}

/** The agent has stopped: 'done', 'paused', 'stopped' or 'failed'. Returns what
 *  went wrong with the hooks themselves. */
export async function whenDone(hooks, state, request, { cwd }) {
  const results = await Promise.all((hooks?.done || []).map(async (hook) => {
    const res = await runHook(hook, 'done', { cwd, more: { state, request } });
    return res.ok ? '' : `hook failed (${res.why}): ${hook.run}${res.text ? `\n  ${res.text.slice(0, 500)}` : ''}`;
  }));
  return results.filter(Boolean);
}
