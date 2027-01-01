// ---------------------------------------------------------------------------
// Slash commands. All start with "/". Kept small on purpose — zen.
// ---------------------------------------------------------------------------

import { READONLY_COMMANDS, GIT_READ_SUBCOMMANDS } from './approval.js';
import { MODES } from './policy.js';
import { readdirSync } from 'node:fs';
import path from 'node:path';

// Greenlisted read-only command names (sorted) and their one-line descriptions.
const CMD_NAMES = READONLY_COMMANDS.map(([name]) => name).sort();
const CMD_DESC = new Map(READONLY_COMMANDS);
const GIT_SUBS = [...GIT_READ_SUBCOMMANDS].sort();

export function buildCommands(app) {
  const cmds = [
    {
      name: 'help',
      description: 'show this help',
      run: () => app.cmdHelp(),
    },
    {
      name: 'model',
      description: 'show or switch model  [/model <id>]',
      run: (args) => app.cmdModel(args),
    },
    {
      name: 'effort',
      description: 'how much the model thinks  [/effort low|medium|high|xhigh|max|default]',
      run: (args) => app.cmdEffort(args),
    },
    {
      name: 'provider',
      description: 'switch provider  [/provider <name>]',
      run: (args) => app.cmdProvider(args),
    },
    {
      name: 'clear',
      description: 'clear the transcript',
      run: () => app.cmdClear(),
    },
    {
      name: 'zen',
      description: 'toggle zen mode (hide status line)',
      run: () => app.cmdZen(),
    },
    {
      name: 'theme',
      description: 'force theme: auto | dark | light',
      run: (args) => app.cmdTheme(args),
    },
    {
      name: 'compact',
      description: 'replace the older conversation by a handover  [/compact <what to keep>|on|off]',
      run: (args) => app.cmdCompact(args),
    },
    {
      name: 'context',
      description: 'how full the model context window is',
      run: () => app.cmdCompactInfo(),
    },
    {
      name: 'save',
      description: 'save transcript to a file',
      run: (args) => app.cmdSave(args),
    },
    {
      name: 'mode',
      description: 'approval mode: plan | ask | guarded | auto | yolo  [/mode <name>]',
      run: (args) => app.cmdMode(args),
    },
    {
      name: 'permissions',
      description: 'show the approval rules and remembered grants  [/permissions clear]',
      run: (args) => app.cmdPermissions(args),
    },
    {
      name: 'writes',
      description: 'folders open for writing  [/writes add|remove <folder>]',
      run: (args) => app.cmdWrites(args),
    },
    {
      name: 'approve',
      description: 'toggle auto-approve of tool actions (shorthand for /mode auto; Ctrl+A accepts everything)',
      run: () => app.cmdApprove(),
    },
    {
      name: 'goal',
      description: 'work unattended until an objective is met  [/goal <objective> [--check <command>]|pause|resume|clear]',
      run: (args) => app.cmdGoal(args),
    },
    {
      name: 'undo',
      description: 'put back the files changed since your last message',
      run: () => app.cmdUndo(),
    },
    {
      name: 'redo',
      description: 'do again what /undo took back',
      run: () => app.cmdUndo(true),
    },
    {
      name: 'todo',
      description: 'work through TODO.md until it is done or needs you  [/todo <request>|new|check|convert|stop]',
      run: (args) => app.cmdTodo(args),
    },
    {
      name: 'jobs',
      description: 'background jobs  [/jobs kill <n>] [/jobs checkin on|off]',
      run: (args) => app.cmdJobs(args),
    },
    {
      name: 'copy',
      description: 'copy the last answer to the clipboard',
      run: () => app.cmdCopy(),
    },
    {
      name: 'mouse',
      description: 'toggle mouse capture (off = native text selection)',
      run: (args) => app.cmdMouse(args),
    },
    {
      name: 'details',
      description: 'roll up / expand tool output  [/details on|off|last]',
      run: (args) => app.cmdDetails(args),
    },
    {
      name: 'mcp',
      description: 'list/use MCP tool servers (grassgis, debtool, geovision, xerj)',
      run: (args) => app.cmdMcp(args),
    },
    {
      name: 'sessions',
      description: 'list previous agent sessions for this folder',
      run: (args) => app.cmdSessions(args),
    },
    {
      name: 'resume',
      description: 'resume a previous session [/resume <source|id>]',
      run: (args) => app.cmdResume(args),
    },
    {
      name: 'cwd',
      description: 'show working directory',
      run: () => app.cmdCwd(),
    },
    {
      name: 'quit',
      description: 'exit lacli',
      run: () => app.quit(),
    },
  ];

  // Aliases
  const aliases = { q: 'quit', exit: 'quit', h: 'help', '?': 'help', c: 'clear', m: 'model' };
  for (const [alias, target] of Object.entries(aliases)) {
    const base = cmds.find((c) => c.name === target);
    cmds.push({ name: alias, description: `alias for /${target}`, run: base.run, hidden: true });
  }

  return cmds;
}

/** Vim-ish ex commands, typed the way muscle memory types them — `:q` above
 *  all. They map onto slash commands, so aliases, arguments and `yes=false`
 *  confirmations all still apply. Anything else colon-led resolves against the
 *  command registry (`:mode plan`, `:clear`), and anything not found there is
 *  left alone and sent to the model as ordinary text rather than swallowed. */
export const EX_COMMANDS = new Map([
  ['q', 'quit'], ['qa', 'quit'], ['qall', 'quit'], ['quit', 'quit'],
  ['q!', 'quit'], ['qa!', 'quit'], ['wq', 'quit'], ['wq!', 'quit'],
  ['x', 'quit'], ['xit', 'quit'], ['exit', 'quit'], ['stop', 'quit'],
  ['w', 'save'], ['write', 'save'],
  ['h', 'help'], ['help', 'help'], ['man', 'help'],
]);

/** Ex commands whose name promises a write: `:wq`/`:x` flush the transcript
 *  first, because in vim those keys write. Plain `:q` discards, exactly as it
 *  looks. */
export const EX_WRITES = new Set(['wq', 'wq!', 'x', 'xit']);

const EX_RE = /^:([A-Za-z][A-Za-z_!?-]*)(?:\s+([\s\S]*))?$/;

/** The command word of a `:cmd` line, lowercased, or null if it is not one. */
export function exWord(text) {
  const m = EX_RE.exec(String(text ?? '').trim());
  return m ? m[1].toLowerCase() : null;
}

/** True for `:wq`/`:x` — keys whose name promises a write. */
export function exWrites(text) {
  return EX_WRITES.has(exWord(text));
}

/** Rewrite a leading `:cmd` into `/cmd`, or null if it is not a command. */
export function exToSlash(text, names) {
  const m = EX_RE.exec(String(text ?? '').trim());
  if (!m) return null;
  const word = m[1].toLowerCase();
  const name = EX_COMMANDS.get(word) ?? (names?.has(word) ? word : undefined);
  if (!name) return null;
  return m[2] ? `/${name} ${m[2]}` : `/${name}`;
}

/** Completion source for the line editor. */
export function slashCompleter(commands, opts = {}) {
  const root = () => opts.app?.cwd ?? process.cwd();
  return (value) => {
    // ":q<Tab>" completes as if it had been typed "/q<Tab>", so both ways of
    // opening the registry show the same list.
    const v = value.startsWith(':') ? `/${value.slice(1)}` : value;
    if (!v.startsWith('/')) return [];
    const parts = v.slice(1).split(/\s+/);
    if (parts.length === 1) {
      let prefix = parts[0].toLowerCase();
      // ":w" is an ex alias for /save and /save takes no arguments, so there
      // is nothing to complete — offering /writes here would complete a
      // word the user never typed and insert a command they did not mean.
      if (EX_COMMANDS.get(prefix) === 'save') prefix = '\u0000';
      return commands
        .filter((c) => !c.hidden && c.name.startsWith(prefix))
        .map((c) => ({
          label: `/${c.name}`,
          insert: `/${c.name} `,
          description: c.description,
        }));
    }
    // Second word: the mode names, so the postures are discoverable without
    // reading the manual (goose surfaces them the same way in its picker).
    if (parts.length === 2 && parts[0] === 'mode') {
      const prefix = parts[1].toLowerCase();
      return MODES
        .filter((m) => m.name.startsWith(prefix) && m.name !== prefix)
        .map((m) => ({
          label: m.name,
          insert: `/mode ${m.name}`,
          description: m.note,
        }));
    }
    if (parts.length === 2 && parts[0] === 'permissions') {
      return ['clear']
        .filter((s) => s.startsWith(parts[1].toLowerCase()) && s !== parts[1].toLowerCase())
        .map((s) => ({ label: s, insert: `/permissions ${s}`, description: 'drop remembered grants' }));
    }
    if (parts.length === 2 && parts[0] === 'writes') {
      return ['add', 'remove']
        .filter((s) => s.startsWith(parts[1].toLowerCase()) && s !== parts[1].toLowerCase())
        .map((s) => ({ label: s, insert: `/writes ${s} `, description: s === 'add' ? 'open a folder for writing' : 'close a folder' }));
    }
    // "/writes add sr<tab>" offers the launch folder's sub-folders.
    if (parts.length === 3 && parts[0] === 'writes' && ['add', 'remove'].includes(parts[1].toLowerCase())) {
      const word = parts[2];
      const cut = word.lastIndexOf('/');
      const dirPart = cut >= 0 ? word.slice(0, cut) || '/' : '';
      const stem = cut >= 0 ? word.slice(cut + 1) : word;
      let names;
      try { names = readdirSync(path.resolve(root(), dirPart)); } catch { return []; }
      return names
        .filter((n) => n.startsWith(stem) && n !== stem && !n.startsWith('.'))
        .slice(0, 12)
        .map((n) => {
          const full = dirPart === '/' ? `/${n}` : `${dirPart}/${n}`;
          return { label: `${full}/`, insert: `/writes ${parts[1]} ${full}`, description: 'folder' };
        });
    }
    return [];
  };
}

// ---------------------------------------------------------------------------
// Bash command completion. Offers the greenlisted read-only tools (and read
// git subcommands) as the user types the first word of a command, so the
// auto-approved toolset is discoverable and one Tab away. Enabled by default;
// slash commands take precedence and natural-language lines stay untouched
// (a word only completes when it is a >=2-char prefix of a command name).
// ---------------------------------------------------------------------------
export function bashCompleter() {
  return (value, cursor = value.length) => {
    if (typeof value !== 'string' || value.startsWith('/')) return [];
    cursor = Math.max(0, Math.min(cursor, value.length));

    // Locate the whitespace-delimited token that contains the cursor.
    let start = cursor;
    while (start > 0 && !/\s/.test(value[start - 1])) start -= 1;
    let end = cursor;
    while (end < value.length && !/\s/.test(value[end])) end += 1;
    const word = value.slice(start, end);
    const leading = value.slice(0, start).trim();

    // Not at the start of the line: only `git <sub>` is completed further.
    if (leading) {
      const lead = leading.split(/\s+/);
      if (lead[0] !== 'git' || lead.length !== 1 || word.length < 1) return [];
      return GIT_SUBS
        .filter((s) => s.startsWith(word) && s !== word)
        .map((s) => ({
          label: s,
          insert: `${s} `,
          matchStart: start,
          matchEnd: end,
          description: 'git read subcommand',
        }));
    }

    // Command position: complete the first word from the greenlist. Two-char
    // minimum keeps natural-language typing free of completion noise.
    if (word.length < 2) return [];
    return CMD_NAMES
      .filter((n) => n.startsWith(word) && n !== word)
      .map((n) => ({
        label: n,
        insert: `${n} `,
        matchStart: start,
        matchEnd: end,
        description: CMD_DESC.get(n) || '',
      }));
  };
}