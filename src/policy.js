// ---------------------------------------------------------------------------
// Approval policy: named modes + a rule table.
//
// The design is a synthesis of three terminal agents' policies, read from
// their sources (opencode, aider, goose) — see README.md "Approval modes".
//
//  * opencode  a rule is { action, resource, effect } with effect in
//              allow | ask | deny, matched with `*`/`?` globs, LAST MATCH WINS
//              over an ordered array, and NO MATCH MEANS ASK (fail closed).
//              Saved "always allow" approvals are a *fallback* layer: they can
//              settle an `ask` but never undo an authored `allow` or `deny`.
//              A request carries the `save` patterns that "always" would grant;
//              no save patterns means no "always" button.
//  * goose     exactly three postures (auto | approve | smart_approve); human
//              decisions (user bucket) outrank inferred ones (smart_approve
//              bucket); unknown things default to needs-approval; a security
//              layer can demand approval even in auto mode.
//  * aider     every confirmation defaults to YES, and exactly one thing is
//              exempt from --yes-always: a shell command the model proposed
//              (explicit_yes_required). Plus "don't ask again" per subject.
//
// LaCLI's three layers, in charge:
//   floor      threat patterns that demand an explicit human yes in every
//              mode but `yolo` (goose security inspector, aider explicit yes)
//   authored   mode defaults + user config rules, last match wins (opencode)
//   fallback   remembered "always allow" grants, then the read-only
//              classifier — each settles `ask` only, human grants first
//              (goose user > smart_approve)
// ---------------------------------------------------------------------------

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, relative, resolve as resolvePath, sep } from 'node:path';
import { isReadOnlyBash, commandSegments } from './approval.js';
import { isScratch, programs, riskOf, unwrap } from './risk.js';
import { pathIsInsideDir, realPath } from './tools.js';

// ---------------------------------------------------------------------------
// Matcher — opencode packages/core/src/util/wildcard.ts
// ---------------------------------------------------------------------------

/** `*` spans anything (including `/`), `?` is one char, everything else literal.
 *  A trailing " *" also matches the bare prefix, so `git status *` matches
 *  plain `git status`. Anchored: a pattern must match the whole resource. */
export function match(input, pattern) {
  const normalized = String(input).replaceAll('\\', '/');
  let escaped = String(pattern)
    .replaceAll('\\', '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  if (escaped.endsWith(' .*')) escaped = escaped.slice(0, -3) + '( .*)?';
  return new RegExp('^' + escaped + '$', 's').test(normalized);
}

// ---------------------------------------------------------------------------
// Rules: accept a verbose array or a friendly object, keep author order
// ---------------------------------------------------------------------------

const EFFECTS = new Set(['allow', 'ask', 'deny']);

/** Rules for one action: `"ask"` | `"rm *"` | `{ "git *": "allow" }` |
 *  `["rm *", "dd *"]` | `[{ resource, effect }]`. Arrays and objects keep
 *  author order, because order is policy under last-match-wins. */
export function expandActionRules(action, value) {
  const rules = [];
  if (value == null) return rules;
  if (typeof value === 'string') {
    // A bare effect applies to everything; a bare string inside an array is a
    // pattern that asks.
    if (EFFECTS.has(value)) return [{ action, resource: '*', effect: value }];
    return [{ action, resource: value, effect: 'ask' }];
  }
  if (Array.isArray(value)) {
    for (const item of value) rules.push(...expandActionRules(action, item));
    return rules;
  }
  if (typeof value === 'object') {
    for (const [key, val] of Object.entries(value)) {
      if (EFFECTS.has(String(val))) {
        rules.push({ action, resource: key, effect: String(val) });
      } else if (val && typeof val === 'object') {
        rules.push(...expandActionRules(action, val));
      } else if (typeof val === 'string') {
        rules.push({ action, resource: key, effect: 'ask' });
      }
    }
  }
  return rules;
}

/** Top level `permissions` / `deny` / `ask` config: keys name actions (or `*`). */
export function expandPermissions(input) {
  if (input == null) return [];
  if (typeof input === 'string') {
    return EFFECTS.has(input)
      ? [{ action: '*', resource: '*', effect: input }]
      : [{ action: '*', resource: input, effect: 'ask' }];
  }
  if (Array.isArray(input)) {
    // Verbose form: [{ action, resource, effect }, ...]
    const out = [];
    for (const r of input) {
      if (!r || typeof r !== 'object') continue;
      const effect = String(r.effect || '');
      if (!EFFECTS.has(effect)) continue;
      out.push({
        action: String(r.action ?? '*'),
        resource: String(r.resource ?? '*'),
        effect,
      });
    }
    return out;
  }
  if (typeof input === 'object') {
    const out = [];
    for (const [action, value] of Object.entries(input)) {
      out.push(...expandActionRules(action, value));
    }
    return out;
  }
  return [];
}

// ---------------------------------------------------------------------------
// Modes — the posture each tool starts from
// ---------------------------------------------------------------------------

const ALL_ASK = [{ action: '*', resource: '*', effect: 'ask' }];
// The job tools only reach jobs LaCLI started, whose command was already approved.
const JOB_TOOLS = ['job_output', 'job_wait', 'job_kill'];
// `explore` only reads, by its own gates (src/explore.js).
const READS = ['read', 'glob', 'grep', 'explore', 'mcp_servers', 'mcp_tools', ...JOB_TOOLS];
/** Actions that change something on disk and whose resources are absolute
 *  paths — the only ones a write folder can speak to. */
const WRITE_ACTIONS = new Set(['write', 'edit', 'bash']);

export const MODES = [
  {
    // opencode plan mode (`edit: * : deny`) + aider's ask/help coders, which
    // are structurally incapable of writing. Nothing is ever prompted: an ask
    // becomes a deny, so the model is steered to propose instead of do.
    name: 'plan',
    label: 'plan',
    note: 'read and inspect freely, never change anything (asks become denials)',
    rules: [
      { action: '*', resource: '*', effect: 'deny' },
      ...READS.map((a) => ({ action: a, resource: '*', effect: 'allow' })),
      { action: 'bash', resource: '*', effect: 'ask' },
      { action: 'mcp_call', resource: '*', effect: 'ask' },
    ],
    infer: true,
    noAsk: true,
  },
  {
    // goose GooseMode::Approve ("Ask before every tool call"), including its
    // deliberate ignoring of read-only annotations and cached judgements.
    name: 'ask',
    label: 'ask',
    note: 'confirm every tool call, reads included',
    rules: ALL_ASK,
    infer: false,
    defaultYes: true, // aider: confirm_ask defaults to yes
  },
  {
    // goose SmartApprove ("ask only for sensitive tool calls"). This is what
    // LaCLI always did: reading and querying is free, changing things is not,
    // except inside folders the user opened for writing.
    name: 'guarded',
    label: 'guarded',
    note: 'default — reads free, writes inside the folder free, anything else asks',
    rules: [
      ...READS.map((a) => ({ action: a, resource: '*', effect: 'allow' })),
      ...ALL_ASK,
    ],
    infer: true,
    folders: true,
  },
  {
    // goose Auto + opencode --auto + aider --yes-always. Work inside the project
    // just runs, shell included; what leaves it or cannot be taken back
    // (src/risk.js) still asks.
    name: 'auto',
    label: 'auto',
    note: 'works alone inside the project; asks before anything that leaves it or cannot be undone',
    rules: [
      { action: '*', resource: '*', effect: 'allow' },
      ...['bash', 'write', 'edit'].map((a) => ({ action: a, resource: '*', effect: 'ask' })),
    ],
    infer: true,
    folders: true,
    risk: true,
  },
  {
    // opencode --dangerously-skip-permissions: no prompts, no floor. The
    // transcript still records what the floor would have flagged.
    name: 'yolo',
    label: 'yolo',
    note: 'no prompts at all, including the risk floor — not a default, by design',
    rules: [{ action: '*', resource: '*', effect: 'allow' }],
    infer: false,
    noFloor: true,
  },
];

// goose keeps `chat` as a deserialising alias for Approve; LaCLI aliases the
// words the other three agents already use.
export const MODE_ALIASES = {
  smart_approve: 'guarded',
  smart: 'guarded',
  default: 'guarded',
  approve: 'ask',
  chat: 'ask',
  manual: 'ask',
  review: 'ask',
  autonomous: 'auto',
  never_ask: 'auto',
  autoapprove: 'auto',
  'auto-approve': 'auto',
  yes: 'auto',
  'yes-always': 'auto',
  readonly: 'plan',
  'read-only': 'plan',
  bypass: 'yolo',
  'dangerously-skip-permissions': 'yolo',
  full: 'yolo',
};

export const DEFAULT_MODE = 'guarded';

export function modeNamed(input) {
  const raw = String(input || '').trim().toLowerCase();
  if (!raw) return null;
  const name = MODE_ALIASES[raw] || raw;
  return MODES.find((m) => m.name === name) || null;
}

// ---------------------------------------------------------------------------
// The risk floor — never silently allowed (except by yolo)
//
// goose security/patterns.rs THREAT_PATTERNS (RiskLevel + a message), aider
// explicit_yes_required, opencode metadata.required ("survives every auto
// mode"). Kept deliberately short: the classifier in approval.js does the
// read-only reasoning, this only names what must never run unnoticed.
// ---------------------------------------------------------------------------

export const FLOOR = [
  [/(^|[\s;|&(])rm(\s+-[a-zA-Z]+)*\s+(-[a-zA-Z]*[rf-]|.*\s)--?(no-preserve-root|recursive).*\s\/(\s|$)/, 'recursive delete from root'],
  [/(^|[\s;|&(])rm(\s+-[a-zA-Z]+)*\s+(-[a-zA-Z]+\s+)*(\/|~|\$HOME|\$\/)(\s|$)/, 'delete of a home or root path'],
  [/\brm\s+(-[a-zA-Z]+\s+)*-\w*[rf]\w*\s+\/home\b/, 'recursive delete under /home'],
  [/(curl|wget|fetch)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da|k|c)?sh\b/, 'remote script piped into a shell'],
  [/\bdd\b[^|;&]*\bof=\/dev\//, 'raw write to a block device'],
  [/\b(mkfs(\.\w+)?|fdisk|parted|sgdisk|wipefs)\b[^|;&]*\/dev\//, 'partition or filesystem rewrite'],
  [/:\(\)\s*\{.*\|.*\};\s*:/, 'fork bomb'],
  [/\bchmod\b[^|;&]*(-R\s+)?[0-7]*777[^\d]*\s+\/(\s|$)/, 'world-writable root'],
  [/\b(chown|chgrp)\b[^|;&]*-R[^|;&]*\s+\/(\s|$)/, 'recursive ownership change from root'],
  [/\bgit\s+push\b.*(?:--force(?:-with-lease)?|--no-verify|\s-f(\s|$))/, 'forced or hook-skipping git push'],
  [/\bgit\s+(reset\s+--hard|clean\s+-[a-zA-Z]*f)/, 'discarding uncommitted work'],
  [/\bDROP\s+(TABLE|DATABASE)\b/i, 'SQL drop'],
  [/\b(truncate|delete\s+from)\b.*\bwhere\s+1\s*=\s*1\b/i, 'SQL mass delete'],
];

// Programs that are on the floor whatever their arguments. Matched on the name
// of the program, so that `grep shutdown src` is still only a search.
const FLOOR_PROGRAMS = {
  sudo: 'privilege escalation (sudo)', doas: 'privilege escalation (doas)', su: 'privilege escalation (su)',
  shutdown: 'stopping the machine', reboot: 'stopping the machine', poweroff: 'stopping the machine', halt: 'stopping the machine',
};

/** The floor finding for a shell command, or null. */
export function floorHit(command) {
  // A here-document is the content of a file, not something that runs.
  const text = String(command || '').replace(/<<-?\s*(['"]?)([\w.-]+)\1([^\n]*)\n[\s\S]*?\n\t*\2(?=\n|$)/g, '$3');
  if (isReadOnlyBash(text)) return null;
  for (const [re, why] of FLOOR) if (re.test(text)) return why;
  let started;
  try { started = programs(text); } catch { started = text.split(/[\s;|&()'"`]+/).map((w) => [w]); }
  for (const [name, ...args] of started) {
    if (Object.hasOwn(FLOOR_PROGRAMS, name)) return FLOOR_PROGRAMS[name];
    if (/^(ba|z|da|k)?sh$/.test(name) && args.includes('-c')) {
      const why = floorHit(args[args.indexOf('-c') + 1]);
      if (why) return why;
    }
    if (name === 'crontab' && args.includes('-r')) return 'disabling system services or jobs';
    if (name === 'systemctl' && args.some((a) => /^(disable|mask|stop)$/.test(a))) return 'disabling system services or jobs';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Resources and save patterns — what a rule matches, what "always" grants
// ---------------------------------------------------------------------------

/** Opaque shell (substitution, redirection, unbalanced quoting): no rule can
 *  describe it, so it can never be saved as an approval (opencode
 *  shell/permissions.ts unanalyzable branch). */
export const OPAQUE = '<opaque command>';

function bashResources(command) {
  const segs = commandSegments(command);
  if (!segs) return { resources: [OPAQUE], opaque: true };
  return { resources: segs, opaque: false };
}

// opencode shell/parse.ts: a prefix names what a command *does*, so
// `docker ps -a` approves `docker ps`, not all of docker.
const TWO_WORD = new Set([
  'git', 'docker', 'podman', 'kubectl', 'helm', 'npm', 'npx', 'pnpm', 'yarn',
  'pip', 'pip3', 'uv', 'cargo', 'go', 'make', 'cmake', 'brew', 'apt',
  'apt-get', 'dpkg', 'snap', 'flatpak', 'sqlite3', 'tar',
]);
const THREE_WORD = new Set(['aws', 'az', 'doctl', 'gcloud', 'gh', 'sfdx', 'eksctl', 'terraform']);
const THREE_PAIR = new Set([
  'git remote', 'git stash', 'git config', 'docker compose', 'docker system',
  'kubectl config', 'npm run', 'cargo run', 'docker network', 'docker volume',
]);

/** Programs that run whatever they are given, or delete it. */
const BROAD = new Set([
  'python', 'python3', 'node', 'deno', 'ruby', 'perl', 'php', 'lua', 'R', 'Rscript', 'julia', 'bash', 'sh', 'zsh', 'dash', 'fish',
  'eval', 'exec', 'source', '.', 'ssh', 'rm', 'rmdir', 'shred', 'mv', 'dd', 'chmod', 'chown', 'curl', 'wget', 'find', 'kill',
  'sudo', 'xargs', 'env',
]);

/** The patterns an "always allow" answer writes for one subcommand. '' when none is safe. A bare
 *  command still gets a wildcard: the trailing " *" also matches the bare form,
 *  so one answer covers `ls` and `ls -la` alike. */
export function commandSavePattern(segment) {
  const text = String(segment).trim();
  const tokens = unwrap(text.split(/\s+/));
  const head = tokens[0] || '';
  // `python3 *` or `rm *` would allow anything at all: for those, "always"
  // means this exact command. With a wildcard in it even that is too wide.
  if (tokens.length < text.split(/\s+/).length || /^\w+=/.test(head) || BROAD.has(head.split('/').pop())) return /[*?]/.test(text) ? '' : text;
  if (!/^[\w.+/~-]+$/.test(head)) return `${head} *`;
  if (tokens.length > 2 && THREE_PAIR.has(`${head} ${tokens[1]}`)) {
    return `${tokens.slice(0, 3).join(' ')} *`;
  }
  if (THREE_WORD.has(head) && tokens.length > 2) return `${tokens.slice(0, 3).join(' ')} *`;
  if (TWO_WORD.has(head) && tokens.length > 1) return `${tokens.slice(0, 2).join(' ')} *`;
  return `${head} *`;
}

/** Path-ish resource, relative to cwd when it is inside (opencode keeps
 *  project-relative resources so a rule survives a moved checkout). */
function pathResource(path, cwd) {
  const target = realPath(resolvePath(cwd || process.cwd(), String(path || '')));
  const rel = relative(realPath(cwd || process.cwd()), target);
  const inside = rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !rel.startsWith('../'));
  return { resource: inside ? rel || '.' : target, inside, target };
}

/** The folder a path lives in (`''` when it is the launch folder itself). */
/** The folder a path sits in, without touching the disk (a new file has no
 *  dirname() answer yet). Stops at the launch folder — above it there is
 *  nothing to offer. */
export function parentDir(resource) {
  const text = String(resource || '');
  const cut = text.lastIndexOf('/');
  return cut > 0 ? text.slice(0, cut) : '';
}

/** Every folder currently open for writing: the machine's saved set plus the
 *  config's `"writes"`. Both are *live* arrays, so `/writes` changing either
 *  one shows up in the next decision with nothing rewired — which is why the
 *  Policy holds the arrays instead of a snapshot of them. */
export function allWriteFolders(grants, configWriteFolders) {
  return [...(grants?.writeFolders || []), ...(configWriteFolders || [])];
}

/** Where a "yes, this folder always" answer belongs. A folder the config's
 *  `"writes"` already opened is the project's own doing and already lives in
 *  the config file, so there is nothing to remember; anything else is this
 *  machine's answer and goes to PERMISSIONS_PATH. */
export function folderSavePath(f, configWriteFolders) {
  return folderCoversPath(configWriteFolders, f) ? null : f;
}

/** The patterns an "always allow" on a read or a search answers with: the
 *  folder itself and everything under it. Nothing is offered for the launch
 *  folder as a whole, because `*` would reach outside it too; scope a
 *  subfolder, or write the rule in config.json. */
function dirScope(dir) {
  if (!dir || dir === '.') return [];
  return [dir, `${dir}/*`];
}

/** What to check, and what "always" would grant, for one tool call. */
export function requestFor(action, args = {}, cwd = process.cwd()) {
  switch (action) {
    case 'bash': {
      const { resources, opaque } = bashResources(args.command);
      // What is already free needs no grant; one part without a safe pattern
      // means "always" would not keep its promise, so it is not offered.
      const save = opaque ? [] : resources.filter((r) => !isReadOnlyBash(r)).map((r) => commandSavePattern(r));
      return {
        resources,
        opaque,
        save: save.every(Boolean) ? [...new Set(save)] : [],
        command: String(args.command || ''),
      };
    }
    case 'write':
    case 'edit': {
      const { resource, inside, target } = pathResource(args.path, cwd);
      return {
        resources: [resource],
        // Absolute, for the folder checks below: the writeFolders list stores
        // absolute paths, and a project-relative resource would compare against
        // them as `/src` vs `/home/you/proj/src` and quietly never match.
        target,
        opaque: false,
        // Grant the one file, not the tool: an exact path has no wildcard, so
        // it only ever matches itself. Goose pins a remembered write approval
        // to the verified destination rather than allowing `edit` everywhere.
        save: [resource],
        inside,
      };
    }
    case 'read': {
      const { resource } = pathResource(args.path, cwd);
      return { resources: [resource], opaque: false, save: dirScope(parentDir(resource)) };
    }
    case 'mcp_call': {
      const tool = `${args.server || ''}:${args.tool || ''}`;
      return { resources: [tool], opaque: false, save: [`${args.server || ''}:*`] };
    }
    case 'glob':
    case 'grep': {
      // The resource is the search scope, which is a folder: remember the
      // folder itself and everything under it, so the next search there is
      // covered either way.
      const { resource } = pathResource(String(args.path || '.'), cwd);
      return { resources: [resource], opaque: false, save: dirScope(resource) };
    }
    default:
      return { resources: ['*'], opaque: false, save: [] };
  }
}

// ---------------------------------------------------------------------------
// Inference — the classifier layer. Settles `ask` only, never denies.
// ---------------------------------------------------------------------------

const MCP_MUTATING = /(^|_)(store|remember|write|delete|remove|unlink|link|set|put|create|update|install|exec|run)($|_)/i;
const MCP_READONLY_SERVERS = new Set(['grassgis', 'debtool', 'geovision', 'xerj']);

/** True when the classifier considers this call evidence-wise read-only or
 *  already inside the sandbox the user launched in. */
export function inferredAllow(action, args = {}, cwd = process.cwd(), request = null) {
  switch (action) {
    case 'read':
    case 'glob':
    case 'grep':
    case 'mcp_servers':
    case 'mcp_tools':
    case 'job_output':
    case 'job_wait':
    case 'job_kill':
      return true;
    case 'bash': {
      const command = String(args.command || '');
      // A compound command is only as safe as its riskiest segment: every
      // extracted segment must pass on its own (opencode checks per subcommand).
      if (!isReadOnlyBash(command)) return false;
      if (request && request.opaque) return false;
      return true;
    }
    case 'write':
    case 'edit':
      return Boolean(request && request.inside && !request.target.split(sep).includes('.git'));
    case 'mcp_call': {
      const server = String(args.server || '');
      return MCP_READONLY_SERVERS.has(server) && !MCP_MUTATING.test(String(args.tool || ''));
    }
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// Write folders — a named set of directories the user opened for writing
//
// The `guarded` middle ground between "one file at a time" and "everything in
// cwd": the agent may write freely *inside folders you named* (and anywhere you
// allow by rule), while reads stay free everywhere. The set is a prompt-time
// answer, so it is saved beside the other machine-written grants rather than in
// the hand-authored config; `writes = [...]` in config.json seeds it, and
// `/writes add|remove <folder>` edits it live.
// ---------------------------------------------------------------------------

/** `~`, `~/x`, `$HOME/x` → the home directory. */
export function expandHomeDir(p) {
  const s = String(p || '');
  if (s === '~' || s === '$HOME') return homedir();
  if (s.startsWith('~/') || s.startsWith('$HOME/')) return joinPath(homedir(), s.slice(s.indexOf('/') + 1));
  return s;
}

function joinPath(base, rest) {
  const clean = String(rest || '').replace(/^[/\\]+/, '');
  return clean ? resolvePath(base, clean) : base;
}

/** Absolute, `~`/env-expanded, trailing slash gone — how a folder is stored. */
export function normalizeWriteFolder(p, cwd = process.cwd()) {
  const raw = String(p || '').trim().replace(/^["']|["']$/g, '');
  if (!raw) return '';
  return resolvePath(cwd || process.cwd(), expandHomeDir(raw)).replace(/[/\\]+$/, '') || sep;
}

/** Parse the `writes` config key: a string, a list, or null when unusable. */
export function parseWriteFolders(value, cwd = process.cwd()) {
  const list = value === undefined || value === null
    ? []
    : (Array.isArray(value) ? value : [value]);
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') return null;
    const dir = normalizeWriteFolder(item, cwd);
    if (!dir) return null;
    if (!out.includes(dir)) out.push(dir);
  }
  return out;
}

/** Is this file covered by the open write folders? Absolute on both sides, so
 *  `..` and symlinks-that-were-written-as-absolute-paths cannot step out. */
export function folderCoversPath(folders, target) {
  return (folders || []).some((dir) => pathIsInsideDir(dir, target, '/'));
}

/** What is open right now, for `/writes`: the floor (config, the user's own
 *  hand) and the answer (grants, what the tool asked for). */
export function describeWriteFolders(grants, configWriteFolders) {
  return {
    configured: Array.isArray(configWriteFolders) ? configWriteFolders.slice() : [],
    granted: ((grants && grants.writeFolders) || []).slice(),
    all: allWriteFolders(grants, configWriteFolders),
  };
}

// ---------------------------------------------------------------------------
// Remembered grants ("always allow") — human decisions, authoritative over
// inference, powerless against an authored deny (opencode savedPolicy fallback,
// goose user bucket). Lives beside the config, not inside it, so a config file
// stays hand-editable and a corrupt grants file can never reset silently.
// ---------------------------------------------------------------------------

export class Grants {
  constructor(store) {
    this.store = store; // { load(), save(json) }
    this.entries = [];
    this.corrupt = false;
    // Folders the user opened for writing (see the write-folders section).
    // Kept here because this is the file the program owns; `writes` in
    // config.json seeds it, /writes and the startup prompt change it.
    this.writeFolders = [];
    this.writesCorrupt = false;
    this.dirty = false; // write folders changed in this session, not saved yet
    this.reload();
  }

  reload() {
    const res = this.store.load();
    // Never silently reset a corrupt grants file (goose panics; LaCLI keeps the
    // file untouched, runs with no grants, and tells the user where it is).
    if (res && res.corrupt) {
      this.corrupt = true;
      this.entries = [];
      return;
    }
    this.corrupt = false;
    const list = (res && res.permissions) || [];
    this.entries = list
      .filter((r) => r && typeof r === 'object' && EFFECTS.has(String(r.effect)) && r.action)
      .map((r) => ({
        action: String(r.action),
        resource: String(r.resource || '*'),
        effect: String(r.effect),
        ...(r.project ? { project: String(r.project) } : {}),
      }));
    const wf = parseWriteFolders(res && res.writes);
    this.writesCorrupt = Boolean(res && res.writes !== undefined && res.writes !== null && !wf);
    this.writeFolders = wf || [];
  }

  /** The grants that hold in a folder: those given there, and older ones that
   *  were given for the whole machine. */
  rules(cwd) {
    return this.entries.filter((e) => !e.project || !cwd || pathIsInsideDir(e.project, cwd, '/'));
  }

  /** Add one grant per save pattern; duplicates are ignored (opencode
   *  onConflictDoNothing). With `project`, it holds in that folder only. */
  add(action, patterns, project = null) {
    const added = [];
    for (const resource of patterns || []) {
      if (!resource || resource === OPAQUE) continue;
      const entry = { action: String(action), resource: String(resource), effect: 'allow', ...(project ? { project } : {}) };
      if (this.entries.some((e) => e.action === entry.action && e.resource === entry.resource
        && (!e.project || e.project === project))) continue;
      this.entries.push(entry);
      added.push(entry);
    }
    if (added.length) this._save();
    return added;
  }

  remove(action, resource) {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => !(e.action === action && e.resource === resource));
    if (this.entries.length !== before) this._save();
    return before !== this.entries.length;
  }

  // --- write folders -------------------------------------------------------

  /** Open a folder for writing. Returns true when it was not already open. */
  addWriteFolder(p, cwd = process.cwd()) {
    const dir = normalizeWriteFolder(p, cwd);
    if (!dir || this.writeFolders.includes(dir)) return false;
    this.writeFolders.push(dir);
    this.dirty = true;
    return true;
  }

  /** Close a folder again; also matches a nested entry the user typed. */
  removeWriteFolder(p, cwd = process.cwd()) {
    const dir = normalizeWriteFolder(p, cwd);
    const before = this.writeFolders.length;
    this.writeFolders = this.writeFolders.filter((d) => d !== dir);
    if (this.writeFolders.length !== before) this.dirty = true;
    return this.writeFolders.length !== before;
  }

  /** Persist write folders (only when something changed) and clear dirty. */
  flushWrites() {
    if (!this.dirty) return false;
    this.dirty = false;
    this._save();
    return true;
  }

  /** Write both keys: a partial save must never drop the other list. */
  _save() {
    this.store.save({ permissions: this.entries, writes: this.writeFolders });
  }
}

// ---------------------------------------------------------------------------
// Grants file store: ~/.config/lacli/permissions.json
//
// Separate from config.json on purpose: remembered approvals are machine-
// written and grow, and keeping them out of the hand-edited config means a
// stray "always" cannot clobber a user's provider settings. Writes go through a
// temp file + rename (goose write_permission_map: atomic rename under lock).
// ---------------------------------------------------------------------------

export function grantsStore(file) {
  return {
    file,
    load() {
      let raw;
      try {
        if (!existsSync(file)) return { permissions: [] };
        raw = readFileSync(file, 'utf8');
      } catch {
        return { permissions: [] };
      }
      try {
        const parsed = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ''));
        return Array.isArray(parsed) ? { permissions: parsed } : parsed;
      } catch {
        return { corrupt: true, permissions: [] };
      }
    },
    save(json) {
      try {
        mkdirSync(dirname(file), { recursive: true });
        const tmp = `${file}.tmp-${process.pid}`;
        writeFileSync(tmp, JSON.stringify(json, null, 2) + '\n', 'utf8');
        renameSync(tmp, file);
        return true;
      } catch {
        return false;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// The policy
// ---------------------------------------------------------------------------

export class Policy {
  /**
   * @param opts.mode       mode name or alias
   * @param opts.rules      authored config rules (already expanded)
   * @param opts.grants     Grants instance (may be null)
   * @param opts.cwd        launch folder, for write containment
   * @param opts.interactive false when nobody can answer a prompt
   * @param opts.repeatLimit identical-call streak that forces a confirmation
   */
  constructor(opts = {}) {
    this.mode = modeNamed(opts.mode) || modeNamed(DEFAULT_MODE);
    this.rules = Array.isArray(opts.rules) ? opts.rules : [];
    this.grants = null;
    if (opts.grants) {
      // Accept a Grants instance or a bare store ({ load, save }) for tests.
      this.grants = typeof opts.grants.rules === 'function' ? opts.grants : new Grants(opts.grants);
    }
    this.cwd = opts.cwd || process.cwd();
    this.interactive = opts.interactive !== false;
    this.repeatLimit = opts.repeatLimit == null ? 3 : opts.repeatLimit;
    // Folders opened for writing: the machine's saved set (the live array on
    // the Grants object, so /writes and an approval answer take effect on the
    // next tool call) plus the config's `"writes"`, which live in the config
    // file. Either source may be omitted.
    this.configWriteFolders = opts.configWriteFolders || [];
    this._recent = [];
    this.unattended = false;  // set during a run nobody watches (src/runs.js)
    this.skippedTurn = false; // aider ConfirmGroup: "(S)kip all" for this turn
    this.lastWaived = null;   // floor finding overridden by yolo, for the transcript
  }

  setMode(name) {
    const mode = modeNamed(name);
    if (!mode) throw new Error(`unknown mode: ${name}`);
    this.mode = mode;
    return mode;
  }

  /** Folders currently open for writing: the machine's set and the config's. */
  folders() {
    return allWriteFolders(this.grants, this.configWriteFolders);
  }

  /** Would this path be allowed as a write right now — by an open folder, a
   *  remembered grant or an authored rule? Used to decide whether there is
   *  anything worth asking about at all. */
  wouldAllowWrite(path) {
    const d = this.decide('write', { path });
    return d.effect === 'allow';
  }

  /** Does the current mode let open folders authorise a write? A mode whose
   *  whole promise is "no prompts" must not be narrowed by them. */
  usesFolders() {
    return Boolean(this.mode.folders);
  }

  /** Authored layer: mode defaults, then config rules (later wins). */
  authoredRules() {
    return [...this.mode.rules, ...this.rules];
  }

  /** Last matching authored rule for one resource, or undefined. */
  matchAuthored(action, resource) {
    return this.authoredRules().findLast(
      (r) => match(action, r.action) && match(resource, r.resource),
    );
  }

  /** Combine per-resource effects: deny > ask > allow (opencode evaluateAll). */
  static combine(effects) {
    if (effects.includes('deny')) return 'deny';
    if (effects.includes('ask')) return 'ask';
    return 'allow';
  }

  /** Authored verdict across all resources of a request. */
  evaluate(action, resources) {
    const per = resources.map((res) => this.matchAuthored(action, res));
    const effects = per.map((r) => (r ? r.effect : 'ask')); // no match ⇒ ask
    return { effect: Policy.combine(effects), rules: per };
  }

  /** True when every resource is denied: the tool is hidden from the model
   *  (opencode isActionDenied, used for tool discovery). */
  isDenied(action) {
    const probe = this.evaluate(action, ['*']);
    return probe.effect === 'deny';
  }

  /** Whether LaCLI may read a file by itself: not when a rule of the user
   *  denies it or wants to be asked. */
  opensFreely(path) {
    const { effect, rules } = this.evaluate('read', requestFor('read', { path }, this.cwd).resources);
    return effect !== 'deny' && !rules.some((r) => r?.effect === 'ask' && this.rules.includes(r));
  }

  /** Tools the model may be offered at all. */
  visibleTools(defs) {
    return defs.filter((d) => !this.isDenied(d.name));
  }

  /** Whether a silently-allowed call is worth watching for a loop: never in
   *  `yolo`, whose whole promise is that nothing will interrupt. */
  watchesRepeats() {
    return !this.mode.noFloor && this.repeatLimit > 0;
  }

  /** Repeated identical call (goose RepetitionInspector, opencode V1 doom_loop). */
  noteRepeat(key) {
    // Looking at a job again is waiting, not a loop.
    if (/^job_/.test(key)) return false;
    this._recent.push(key);
    if (this._recent.length > 8) this._recent.shift();
    if (!this.repeatLimit) return false;
    const n = this.repeatLimit;
    if (this._recent.length < n) return false;
    return this._recent.slice(-n).every((k) => k === key);
  }

  resetTurn() {
    this.skippedTurn = false;
    this._recent = [];
  }

  /**
   * Full decision for one tool call.
   * @returns {{ action, resources, effect, required, save, reason, opaque }}
   */
  decide(action, args = {}) {
    const request = requestFor(action, args, this.cwd);
    const { resources, opaque } = request;
    let { save } = request;

    // 1. floor — computed even in `yolo`, so the transcript can say what was
    //    stepped over rather than pretending the command looked harmless.
    let floor = null;
    if (action === 'bash') floor = floorHit(request.command);

    const base = this.evaluate(action, resources);
    let effect = base.effect;
    let reason = base.rules.find(Boolean) ? null : 'no rule matched';

    // 2. fallback layers: they may only settle `ask` (never undo allow/deny).
    //    In `auto` the question is what the call reaches: work that stays in
    //    the project just runs. An "ask" the user wrote in the config is an
    //    instruction, not a default, and is left standing.
    const byUser = base.rules.some((r) => r && this.rules.includes(r));
    const risk = effect === 'ask' && this.mode.risk ? this.riskIn(action, request) : null;
    // What the user wants to be asked about. Only their own "always" settles it:
    // not the read-only classifier, not an open folder, not the mode.
    let asked = effect === 'ask'
      ? resources.filter((_, i) => base.rules[i]?.effect === 'ask' && this.rules.includes(base.rules[i])) : [];
    if (asked.length) reason = 'your rules say to ask';
    if (effect === 'ask') {
      if (this.grants) {
        // A grant for the whole machine ("rm *", from before grants belonged
        // to a project) never meant this particular risk.
        const rules = this.grants.rules(this.cwd).filter((g) => !risk || g.project);
        const granted = (res) => rules.some(
          (g) => g.effect === 'allow' && match(action, g.action) && match(res, g.resource),
        );
        asked = asked.filter((res) => !granted(res));
        if (resources.every(granted)) { effect = 'allow'; reason = 'remembered'; }
      }
      if (effect === 'ask' && !asked.length && this.mode.infer && inferredAllow(action, args, this.cwd, request)) {
        effect = 'allow';
        reason = 'read-only';
      }
      if (effect === 'ask' && this.mode.risk && !byUser) {
        if (risk) reason = risk;
        else { effect = 'allow'; reason = 'inside the project'; }
      }
    }

    // 2b. folders opened for writing (/writes, the startup prompt, the config
    //     `writes` key). A second way to earn trust: the ask is settled because
    //     every resource lives inside a folder the user named. Like a saved
    //     grant it can only settle `ask`, never undo an authored deny, and it
    //     never overrides the risk floor below.
    let covered = null;
    const folderTool = action === 'write' || action === 'edit';
    if (effect === 'ask' && !asked.length && folderTool && request.target && this.usesFolders()) {
      const folders = this.folders();
      if (folders.length && folderCoversPath(folders, request.target)) {
        effect = 'allow';
        // Which folder vouched for it, so the UI can say where a silent write
        // came from. `reason` is left alone, so /permissions still reports
        // whether a rule or a remembered grant settled the call.
        covered = folders.filter((d) => folderCoversPath([d], request.target));
      }
    }

    // 3. the floor upgrades an allow to a confirmation that cannot be waived
    //    by a blanket mode; only `yolo` steps over it (recorded, not silent).
    //    A denial always stands: the floor demands a human, and "the user said
    //    never" is already a human answer (opencode checks deny before anything
    //    else can influence it).
    let required = false;
    if (floor && effect !== 'deny') {
      if (this.mode.noFloor) this.lastWaived = floor;
      else { effect = 'ask'; required = true; reason = floor; }
    }

    // 4. a mode that never leaves an ask standing (plan: proposes, does not do).
    //    Looking at something the user wants to be asked about is no change: ask.
    const look = asked.length && inferredAllow(action, args, this.cwd, request) && !folderTool;
    if (effect === 'ask' && this.mode.noAsk && !look) {
      effect = 'deny';
      required = false;
      reason = reason && reason !== 'read-only' ? reason : `${this.mode.label} mode does not change things`;
    }

    // 5. nobody to ask, or the human already declined the rest of this turn:
    //    an ask becomes a denial rather than hanging (opencode Unattended:
    //    "needs approval, and nobody is present to give it"; goose refuses to
    //    run an approval-requiring session non-interactively at all).
    let unattended = false;
    let skipped = false;
    if (effect === 'ask' && (!this.interactive || this.unattended)) {
      effect = 'deny';
      required = false;
      unattended = true;
      reason = `needs approval, and nobody is present to give it${reason && reason !== 'no rule matched' ? `: ${reason}` : ''}`;
    } else if (effect === 'ask' && this.skippedTurn) {
      effect = 'deny';
      required = false;
      skipped = true;
      reason = 'you skipped the rest of this turn';
    }

    // "always allow" is only offered when there is something safe to grant
    // (opencode: no save patterns ⇒ no always button; goose hides it behind a
    // security alert).
    //  A yes to one path elsewhere is a yes to that command, not to `cp *`.
    const exact = risk && action === 'bash' && /outside the project|only the shell|whole project|\.git/.test(risk);
    if (exact) save = resources.some((r) => /[*?]/.test(r)) ? [] : resources;
    // Reading commands carry no pattern of their own, since nobody asks for them.
    if (action === 'bash' && asked.length && !exact && !opaque) {
      const more = asked.map((r) => commandSavePattern(r));
      save = more.every(Boolean) ? [...new Set([...save, ...more])] : [];
    }
    const canSave = !opaque && !required && save.length > 0 && effect === 'ask';
    // A write also offers the folder it sits in: saying yes to src/app.js
    // usually means "and the rest of src", and /writes is the same promise
    // asked the other way round. Only when the path is inside the launch folder
    // and no existing folder grant already covers it (then nothing is asked).
    let folder = '';
    // Where opening that folder would be written: null means the config's
    // `"writes"` already covers it, so there is nothing to remember.
    let saveFolder = null;
    if (canSave && folderTool && request.inside && request.target) {
      const parent = parentDir(request.target);
      const folders = this.folders();
      if (parent && !folderCoversPath(folders, parent)) {
        folder = parent;
        saveFolder = folderSavePath(parent, this.configWriteFolders);
      }
    }

    return {
      action,
      resources,
      opaque,
      effect,
      required,
      reason,
      unattended,
      skipped,
      covered: covered || [],
      save: canSave ? save : [],
      // The folder an "f" would open for writing, or '' when there is nothing
      // to offer (outside the launch folder, already covered, not a write).
      folder,
      saveFolder,
      saveShown: save.length > 0 && !opaque,
      key: `${action} ${resources.join(' ')}`,
    };
  }

  /** What about this call reaches beyond the project, or null (src/risk.js). */
  riskIn(action, request) {
    if (action === 'bash') return riskOf(request.command, { cwd: this.cwd, folders: this.folders() });
    if (!request.target) return null;
    if (request.target.split(sep).includes('.git') && !isScratch(request.target, this.cwd)) return 'changes files inside .git';
    return folderCoversPath([this.cwd, tmpdir(), ...this.folders()], request.target) ? null : 'outside the project';
  }

  /** Persist an "always allow" answer for a decision. */
  remember(decision) {
    if (!this.grants || !decision.save.length) return [];
    return this.grants.add(decision.action, decision.save, this.cwd);
  }
}
