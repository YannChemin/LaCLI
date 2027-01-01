// ---------------------------------------------------------------------------
// What `auto` may run without a human.
//
// Work inside the project is the job: builds, tests, edits, deleting build
// output. What needs a human is what leaves the project or cannot be taken
// back: files elsewhere, other machines, published things, git history, the
// system. riskOf() names the first such thing in a shell command, or null.
//
// This reads the command, it does not confine it: a script the agent wrote
// can still do anything. It catches mistakes, not malice.
// ---------------------------------------------------------------------------

import { existsSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

import { safeSegment } from './approval.js';
import { pathIsInsideDir } from './tools.js';

/** Stands for text only the shell will know: $(...), unknown variables. */
const UNKNOWN = '\u0000';
const DEVICES = /^\/dev\/(null|stdout|stderr|stdin|tty|fd\/\d+)$/;

/** The commands of a shell line, in order: { words, writes, cwd }. `writes` are
 *  the files redirected to. Known variables and `cd` are followed. Throws
 *  when quotes or brackets do not close. */
export function readShell(text, { cwd = process.cwd(), vars = {} } = {}) {
  const out = [];
  const env = { HOME: homedir(), TMPDIR: tmpdir(), ...vars };
  const state = { cwd };
  const src = String(text);
  let words = [];
  let writes = [];
  let word = null;
  let wantsFile = false;
  const heredocs = [];
  const outer = []; // folders to return to after (...)
  let result = UNKNOWN; // what the last $(...) stands for

  const pushWord = () => {
    if (word === null) return;
    if (wantsFile) writes.push(word); else words.push(word);
    wantsFile = false;
    word = null;
  };
  const pushCommand = () => {
    pushWord();
    wantsFile = false;
    let w = words;
    while (w.length && /^(do|then|else|elif|if|while|until|!|\{)$/.test(w[0])) w = w.slice(1);
    if (w[0] === 'for' || w[0] === 'select') {
      // The loop variable stands for the values it takes; the one that leaves
      // the project, if any, is the one worth checking.
      const values = w.slice(3);
      const far = values.find((v) => /^[/~]|\.\.|\u0000/.test(v));
      env[w[1]] = far ?? values[0] ?? UNKNOWN;
      w = [];
    } else if (/^(done|fi|esac|case|\})$/.test(w[0] || '')) w = [];
    while (w.length && /^[A-Za-z_]\w*\+?=/.test(w[0])) {
      const at = w[0].indexOf('=');
      env[w[0].slice(0, at).replace('+', '')] = w[0].slice(at + 1);
      w = w.slice(1);
    }
    if (w.length || writes.length) out.push({ words: w, writes, cwd: state.cwd });
    if (w[0] === 'cd' || w[0] === 'pushd') {
      const to = w.slice(1).find((a) => !a.startsWith('-')) ?? homedir();
      state.cwd = to.includes(UNKNOWN) || state.cwd === null ? null : resolve(state.cwd, tilde(to));
    }
    words = [];
    writes = [];
  };
  const add = (s) => { word = (word ?? '') + s; };
  /** Text of a (...) or `...` starting after i; returns the index of its end. */
  const nested = (i, close) => {
    let depth = 1;
    let quote = null;
    let j = i;
    for (; j < src.length; j++) {
      const c = src[j];
      if (c === '\\') { j++; continue; }
      if (quote) { if (c === quote) quote = null; continue; }
      if (close === ')' && (c === "'" || c === '"')) quote = c;
      else if (c === close && --depth === 0) break;
      else if (close === ')' && c === '(') depth++;
    }
    if (depth) throw new Error('unclosed bracket');
    const inner = readShell(src.slice(i, j), { cwd: state.cwd ?? cwd, vars: env });
    out.push(...inner);
    // A fresh temporary folder is the one result that is known well enough.
    result = inner.length === 1 && inner[0].words[0] === 'mktemp' ? resolve(tmpdir(), 'mktemp') : UNKNOWN;
    return j;
  };
  const variable = (i) => {
    const m = /^\$(?:\{(\w+)\}|([A-Za-z_]\w*)|\{[^}]*\}|[\d@*#?$!-])/.exec(src.slice(i));
    if (!m) { add('$'); return i; }
    const name = m[1] || m[2];
    if (name === 'PWD') add(state.cwd ?? UNKNOWN);
    else add(name && env[name] !== undefined ? env[name] : UNKNOWN);
    return i + m[0].length - 1;
  };

  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '\\') { if (next !== '\n') add(next ?? ''); i++; continue; }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) throw new Error('unclosed quote');
      add(src.slice(i + 1, end));
      i = end;
      continue;
    }
    if (c === '"') {
      add('');
      for (i++; src[i] !== '"'; i++) {
        if (i >= src.length) throw new Error('unclosed quote');
        if (src[i] === '\\') { i++; add(src[i] ?? ''); } else if (src[i] === '$' && src[i + 1] === '(') {
          i = nested(i + 2, ')'); add(result);
        } else if (src[i] === '$') i = variable(i);
        else if (src[i] === '`') { i = nested(i + 1, '`'); add(result); } else add(src[i]);
      }
      continue;
    }
    if ((c === '$' || c === '<' || c === '>') && next === '(') { i = nested(i + 2, ')'); add(result); continue; }
    if (c === '$') { i = variable(i); continue; }
    if (c === '`') { i = nested(i + 1, '`'); add(result); continue; }
    if (c === '#' && word === null) { while (i + 1 < src.length && src[i + 1] !== '\n') i++; continue; }
    if (c === '<' && next === '<') {
      if (src[i + 2] === '<') { i += 2; continue; } // a here-string is an argument
      const m = /^<<-?\s*(['"]?)([\w.-]+)\1/.exec(src.slice(i));
      if (!m) throw new Error('unreadable here-document');
      heredocs.push(m[2]);
      pushWord();
      i += m[0].length - 1;
      continue;
    }
    if (c === '>' || (c === '&' && next === '>')) {
      if (/^\d$/.test(word || '')) word = null; // the 2 of 2>
      pushWord();
      if (c === '&') i++;
      if (src[i + 1] === '>' || src[i + 1] === '|') i++;
      const fd = /^&(\d|-)/.exec(src.slice(i + 1));
      if (fd) i += fd[0].length; else wantsFile = true;
      continue;
    }
    if (c === '<') { pushWord(); continue; }
    if (c === '\n') {
      pushCommand();
      // The bodies of here-documents are data, not commands.
      while (heredocs.length) {
        const mark = heredocs.shift();
        const rest = src.slice(i + 1);
        const end = new RegExp(`^\\t*${mark.replace(/[.]/g, '\\.')}$`, 'm').exec(rest);
        if (!end) throw new Error('unclosed here-document');
        i += end.index + end[0].length + 1;
      }
      continue;
    }
    if (c === ';' || c === '|' || c === '&' || c === '(' || c === ')') {
      pushCommand();
      // A `cd` inside (...) ends with it.
      if (c === '(') outer.push(state.cwd);
      if (c === ')' && outer.length) state.cwd = outer.pop();
      continue;
    }
    if (/\s/.test(c)) { pushWord(); continue; }
    add(c);
  }
  pushCommand();
  return out;
}

const tilde = (p) => (p === '~' || p.startsWith('~/') ? homedir() + p.slice(1) : p);

/** Programs that only run another one: what counts is the other one. */
const WRAPPERS = new Set(['timeout', 'time', 'nice', 'ionice', 'nohup', 'setsid', 'stdbuf', 'env', 'command', 'exec', 'xargs', 'builtin', 'mmrun']);

/** `timeout 60 env A=1 npm test` → `npm test` */
export function unwrap(words) {
  let w = words;
  while (w.length && WRAPPERS.has(basename(w[0]))) {
    const name = basename(w[0]);
    let i = 1;
    while (i < w.length && (w[i].startsWith('-') || /^[A-Za-z_]\w*=/.test(w[i])
      || (name === 'timeout' && /^[\d.]+[smhd]?$/.test(w[i]))
      || /^-([nkILPsd]|-name|-id|-signal)$/.test(w[i - 1]))) i++;
    w = w.slice(i);
  }
  return w;
}

const GIT_HISTORY = new Set(['commit', 'merge', 'rebase', 'cherry-pick', 'revert', 'am', 'pull', 'filter-branch', 'update-ref', 'notes']);
const LOCAL_URL = /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)([:/]|$)/;
const FLAGGED = {
  ssh: 'another machine (ssh)', scp: 'another machine (scp)', sftp: 'another machine (sftp)', ftp: 'another machine (ftp)',
  nc: 'a raw network connection', ncat: 'a raw network connection', netcat: 'a raw network connection', socat: 'a raw network connection',
  telnet: 'another machine (telnet)', mail: 'sends mail', sendmail: 'sends mail', twine: 'publishes a package',
  apt: 'changes the system (apt)', 'apt-get': 'changes the system (apt-get)', dpkg: 'changes the system (dpkg)', snap: 'changes the system (snap)',
  flatpak: 'changes the system (flatpak)', brew: 'changes the system (brew)', dnf: 'changes the system (dnf)', pacman: 'changes the system (pacman)',
  systemctl: 'changes system services', service: 'changes system services', crontab: 'changes scheduled jobs', at: 'changes scheduled jobs',
  'update-alternatives': 'changes the system', mount: 'changes mounts', umount: 'changes mounts', gsettings: 'changes desktop settings', dconf: 'changes desktop settings',
  pkill: 'stops programs by name', killall: 'stops programs by name', 'xdg-open': 'opens a desktop program',
  terraform: 'changes infrastructure', kubectl: 'changes a cluster', helm: 'changes a cluster', aws: 'changes a cloud account', gcloud: 'changes a cloud account', az: 'changes a cloud account',
};

function gitRisk(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) i += /^(-C|-c|--git-dir|--work-tree)$/.test(args[i]) ? 2 : 1;
  const [verb, ...rest] = args.slice(i);
  const has = (re) => rest.some((a) => re.test(a));
  if (verb === 'push') return 'publishes to a git remote';
  if (GIT_HISTORY.has(verb)) return `writes git history (git ${verb})`;
  if (verb === 'tag' && rest.length && !has(/^-(l|n|-list|-contains)/)) return 'writes git history (git tag)';
  if (verb === 'reset' || verb === 'restore' || verb === 'clean') return `may discard uncommitted work (git ${verb})`;
  if (verb === 'checkout' && (has(/^(--|-f|--force|\.)$/) || has(/[/.]\w+$/))) return 'may discard uncommitted work (git checkout)';
  if (verb === 'stash' && !has(/^(list|show)$/)) return 'moves uncommitted work (git stash)';
  if (verb === 'branch' && has(/^(-D|-d|-M|-f|--delete|--force)$/)) return 'deletes or moves a branch';
  if (verb === 'remote' && has(/^(add|remove|rm|set-url|rename)$/)) return 'changes git remotes';
  if (verb === 'config' && has(/^--(global|system)$/)) return 'changes the git settings of the machine';
  return null;
}

/** In a temporary folder, and not in a project that lives there itself. */
export function isScratch(path, cwd) {
  return [tmpdir(), '/tmp', '/var/tmp'].some((d) => pathIsInsideDir(d, path)) && !pathIsInsideDir(cwd, path);
}

/** Does this git command work on a throwaway repository? Then its history is
 *  nobody's loss. Pushing is never covered: a clone has a real remote. */
function scratchRepo(args, here, cwd, command) {
  if (/worktree|GIT_[A-Z_]*(DIR|TREE|FILE)|--git-dir|--work-tree/.test(command)) return false;
  let dir = here;
  for (let i = 0; args[i]?.startsWith('-'); i += /^-[Cc]$/.test(args[i]) ? 2 : 1) {
    if (args[i] === '-C') dir = dir && args[i + 1] && !args[i + 1].includes(UNKNOWN) ? resolve(dir, args[i + 1]) : null;
  }
  if (!dir || !isScratch(dir, cwd)) return false;
  // After `cd new-folder; git commit` a failed cd leaves git in the project.
  if (!existsSync(dir) && /\bcd\s[^&;|\n]*([;\n]|\|)/.test(command)) return false;
  // A linked worktree in /tmp has a .git file, and the history of the project.
  for (let d = dir; dirname(d) !== d; d = dirname(d)) {
    const git = join(d, '.git');
    if (existsSync(git)) return statSync(git).isDirectory();
  }
  return true;
}

/** Files a command changes, among its words. */
function targets(name, args) {
  const plain = args.filter((a) => !a.startsWith('-'));
  const after = (re) => args.flatMap((a, i) => (re.test(a) && args[i + 1] ? [args[i + 1]] : []));
  switch (name) {
    case 'rm': case 'rmdir': case 'shred': case 'unlink': case 'mv': case 'ln': case 'touch': case 'mkdir':
    case 'truncate': case 'tee': case 'patch': case 'gzip': case 'gunzip': case 'xz': case 'bzip2':
      return plain;
    case 'chmod': case 'chown': case 'chgrp': return plain.slice(1);
    case 'cp': case 'install': case 'rsync': {
      const dir = after(/^(-t|--target-directory)$/);
      return dir.length ? dir : plain.slice(-1);
    }
    case 'dd': return args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3));
    case 'sed': return args.some((a) => /^(-[a-zA-Z]*i|--in-place)/.test(a)) ? plain.slice(args.includes('-e') ? 0 : 1) : [];
    case 'perl': return args.some((a) => /^-\w*i/.test(a)) ? plain.filter((a) => a.startsWith('/')) : [];
    case 'tar': return args.some((a) => /^-?[a-zA-Z]*x/.test(a) || a === '--extract') ? after(/^(-C|--directory)$/)
      : after(/^-?[a-zA-Z]*c[a-zA-Z]*f$/);
    case 'unzip': return after(/^-d$/);
    case 'curl': return after(/^(-o|--output)$/);
    case 'wget': return after(/^(-O|-P|--output-document)$/);
    case 'find': {
      const acts = args.some((a) => a === '-delete') || args.some((a, i) => /^-(exec|execdir|ok)$/.test(a) && !safeSegment([args[i + 1] || '']));
      return acts ? args.slice(0, args.findIndex((a) => a.startsWith('-'))) : [];
    }
    default: return [];
  }
}

/** The first thing in `command` a human should decide, or null. */
export function riskOf(command, { cwd = process.cwd(), folders = [], depth = 0 } = {}) {
  let list;
  try { list = readShell(command, { cwd }); } catch { return 'LaCLI cannot read this command'; }
  const roots = [cwd, tmpdir(), '/tmp', '/var/tmp', ...folders].map((d) => resolve(d));
  const inside = (p) => DEVICES.test(p) || roots.some((r) => pathIsInsideDir(r, p));
  const inGit = (p) => p.split(sep).includes('.git') && !isScratch(p, cwd);

  for (const [n, { words, writes, cwd: here }] of list.entries()) {
    const place = (path) => {
      const p = tilde(path);
      if (p.startsWith(UNKNOWN) || (here === null && !p.startsWith('/'))) return null; // only the shell knows
      return resolve(here ?? cwd, p.split(UNKNOWN)[0]);
    };
    for (const w of writes) {
      const p = place(w);
      if (p && !inside(p)) return `writes outside the project (${w})`;
      if (p && inGit(p)) return 'changes files inside .git';
    }
    const cmd = unwrap(words);
    if (!cmd.length) continue;
    const name = basename(cmd[0]);
    const args = cmd.slice(1);
    const has = (re) => args.some((a) => re.test(a));

    if (/^(ba|z|da|k|fi)?sh$/.test(name) || name === 'eval') {
      const script = name === 'eval' ? args.join(' ') : args[args.findIndex((a) => /^-\w*c$/.test(a)) + 1];
      if (script && (name === 'eval' || has(/^-\w*c$/))) {
        const why = depth > 3 ? 'LaCLI cannot read this command' : riskOf(script, { cwd: here ?? cwd, folders: roots, depth: depth + 1 });
        if (why) return why;
      }
      continue;
    }
    if (/^(rm|rmdir|shred|unlink|mv)$/.test(name) && words.some((w) => basename(w) === 'xargs')) {
      // The paths come through the pipe: judge them by where the search ran.
      const before = list.slice(0, n).flatMap((c) => c.words.slice(1));
      if (!before.length || before.some((w) => { const p = place(w); return /^[~/.]/.test(w) && p && !inside(p); })) return `${name} of paths only the shell knows`;
    }
    for (const t of targets(name, args)) {
      const p = place(t);
      if (/^(rm|rmdir|shred|unlink|mv|find)$/.test(name)) {
        if (p === null) return `${name} of a path only the shell knows`;
        // `rm -rf build/*` is fine, `rm -rf *` at the top is the project.
        const dir = resolve(p.replace(/\/\*$/, ''));
        if (name !== 'find' && (dir === resolve(cwd) || resolve(cwd).startsWith(dir + sep))) return `${name} of the whole project`;
      }
      if (p && inGit(p) && name !== 'find') return `${name} inside .git`;
      if (p && !inside(p)) return `${name} outside the project (${t.replaceAll(UNKNOWN, '…')})`;
    }
    if (safeSegment(cmd)) continue;
    if (name === 'git') {
      const why = gitRisk(args);
      if (why && (/remote$|machine$/.test(why) || !scratchRepo(args, here, cwd, command))) return why;
    }
    if (FLAGGED[name]) return FLAGGED[name];
    if (name === 'kill' && args.some((a) => /^-?\d{2,}$/.test(a))) return 'stops a program by number';
    if (/^(npm|pnpm|yarn|bun)$/.test(name)) {
      if (has(/^(publish|unpublish|login|adduser|deprecate)$/)) return `publishes or signs in (${name})`;
      if (has(/^(-g|--global)$/)) return `installs for the whole machine (${name} -g)`;
    }
    if (name === 'cargo' && has(/^(publish|login|yank)$/)) return 'publishes or signs in (cargo)';
    if (name === 'gh') return 'acts on GitHub';
    if (/^(docker|podman)$/.test(name) && (has(/^(push|login|prune)$/) || /^(volume|system)$/.test(args[0]))) return `${name} ${args[0]} reaches beyond the project`;
    if (name === 'rsync' && has(/^[^/]+:/)) return 'another machine (rsync)';
    if (/^(curl|wget)$/.test(name) && !args.some((a) => LOCAL_URL.test(a))
      && (has(/^(-d|--data.*|-F|--form.*|-T|--upload-file|--post-(data|file).*|--json)$/) || has(/^-?-?(X|request|method)?=?(POST|PUT|PATCH|DELETE)$/))) {
      return `sends data to a server (${name})`;
    }
  }
  return null;
}

/** Names of the programs a command starts, wrappers looked through. */
export function programs(command) {
  return readShell(command).map(({ words }) => unwrap(words)).filter((w) => w.length).map((w) => [basename(w[0]), ...w.slice(1)]);
}
