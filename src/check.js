// ---------------------------------------------------------------------------
// A quick look at a file the model has just changed, so that a mistake comes
// back with the edit that made it and not some steps later (as in aider).
//
// The built-in checks only parse. They run without a question, so none of them
// may execute anything from the file or the project: no `make -n`, no `perl -c`.
// ---------------------------------------------------------------------------

import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname } from 'node:path';

const MAX_SIZE = 2 * 1024 * 1024;
const MAX_REPORT = 1500;
const TIMEOUT = 10_000;

// -I: nothing from the project or the environment is imported.
const python = (body) => (file) => ['python3', '-I', '-W', 'ignore', '-c', `import sys\nf = sys.argv[1]\n${body}`, file];
const PYTHON = python(`try:
    compile(open(f, 'rb').read(), f, 'exec')
except SyntaxError as e:
    sys.exit(f'{f}:{e.lineno}: {type(e).__name__}: {e.msg}\\n{(e.text or "").rstrip()}')
except ValueError as e:
    sys.exit(f'{f}: {e}')`);
const TOML = python(`try:
    import tomllib
except ImportError:
    sys.exit(0)
try:
    tomllib.load(open(f, 'rb'))
except ValueError as e:
    sys.exit(f'{f}: {e}')`);
const JS = (file) => [process.execPath, '--check', file];

/** The shell that a script is for, or null when it is none of ours. */
function shell(file, text) {
  const name = text.match(/^#!.*?\b(\w+)\s*(?:-\S+\s*)*(?:\n|$)/)?.[1];
  if (name && !/^(ba|da)?sh$/.test(name)) return null;
  // `shopt -s extglob` changes the grammar, but is not executed here.
  return name === 'sh' || name === 'dash' ? [name, '-n', file] : ['bash', ...(/\bextglob\b/.test(text) ? ['-O', 'extglob'] : []), '-n', file];
}

const BUILT_IN = {
  '.sh': shell, '.bash': shell, '.py': PYTHON, '.toml': TOML, '.js': JS, '.mjs': JS, '.cjs': JS,
  '.php': (file) => ['php', '-l', file], '.rb': (file) => ['ruby', '-c', file],
};

// JSON with comments goes by the same extension in these.
const LOOSE_JSON = /^([tj]sconfig.*|settings|launch|tasks|extensions|keybindings|devcontainer)\.json$|\.code-workspace$/;

/** Output and exit code. `code` is null when it could not run or took too long.
 *  `leaves`: it may leave something running in the background behind. */
export function runCommand([cmd, ...args], { signal, env, cwd, input, ms = TIMEOUT, leaves = false } = {}) {
  return new Promise((done) => {
    let out = '';
    let child;
    try {
      // Its own process group, so that a slow one can be stopped as a whole.
      child = spawn(cmd, args, { cwd: cwd || tmpdir(), env: { ...process.env, ...env }, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], detached: true });
    } catch { done({ code: null, out }); return; }
    let finished = false;
    const end = (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      done({ code, out });
    };
    const stop = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
      end(null);
    };
    const timer = setTimeout(stop, ms);
    signal?.addEventListener('abort', stop, { once: true });
    const take = (d) => { if (out.length < 50_000) out += d; };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', () => end(null)); // not installed
    child.on('close', end);
    if (leaves) child.on('exit', (code) => setTimeout(() => { end(code ?? 1); child.stdout.destroy(); child.stderr.destroy(); }, 200));
    if (input !== undefined) {
      child.stdin.on('error', () => {}); // it need not read it
      child.stdin.end(input);
    }
    if (signal?.aborted) stop();
  });
}

/** What is wrong with a file: a text, '' when it is fine, null when it was not
 *  checked. `checks` is the `editChecks` setting: true, false, or commands by
 *  extension that come before the built-in checks. */
export async function checkFile(file, { checks = true, signal, cwd } = {}) {
  if (!checks || signal?.aborted) return null;
  let text;
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > MAX_SIZE) return null;
    text = readFileSync(file, 'utf8');
  } catch { return null; }
  const shebang = text.startsWith('#!') ? text.split('\n', 1)[0] : '';
  const ext = extname(file).toLowerCase() || (/\b(ba|da)?sh\b/.test(shebang) ? '.sh' : /\bpython3?\b/.test(shebang) ? '.py' : '');

  const own = typeof checks === 'object' ? checks[ext] : undefined;
  if (own === false) return null;
  if (typeof own === 'string' && own.trim()) {
    const { code, out } = await runCommand(['sh', '-c', own], { signal, cwd, env: { FILE: file } });
    return code === null ? null : code === 0 ? '' : tidy(out) || `exit ${code}: ${own}`;
  }
  if (ext === '.json') {
    if (LOOSE_JSON.test(basename(file))) return null;
    try { JSON.parse(text.replace(/^\uFEFF/, '')); return ''; } catch (e) { return e.message; }
  }
  const command = BUILT_IN[ext]?.(file, text);
  if (!command) return null;
  const { code, out } = await runCommand(command, { signal });
  if (code === null || code === 127) return null;
  // bash only warns about a here-document that never ends.
  return code !== 0 || /here-document at line/.test(out) ? tidy(out) || `exit ${code}` : '';
}

/** Without the parser's own call stack, and not too long. */
function tidy(out) {
  const text = out.split('\n').filter((l) => !/^\s+at |^Node\.js v/.test(l)).join('\n').replace(/\n{2,}/g, '\n').trim();
  return text.length > MAX_REPORT ? `${text.slice(0, MAX_REPORT)}\n… [more]` : text;
}

/** Make a change to a file and say what the check thinks of it: '' or a note
 *  to add to the result of the tool. An error that was there before is named
 *  as such, or the model starts repairing what it did not break. */
export async function withCheck(file, options, change) {
  const before = options.checks ? await checkFile(file, options) : null;
  change();
  const after = options.checks ? await checkFile(file, options) : null;
  if (after) {
    return before
      ? `\nCheck: this file still has an error, as it did before this change:\n${after}`
      : `\nCheck: this change left an error in the file. Fix it, unless your next edit does:\n${after}`;
  }
  return after === '' && before ? '\nCheck: the error this file had is gone.' : '';
}
