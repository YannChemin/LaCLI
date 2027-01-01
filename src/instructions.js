// ---------------------------------------------------------------------------
// What the model is told about the project: where it is, and the notes the
// project keeps for agents. Each folder from the top of the repository down to
// the working folder may have one file, AGENTS.md before CLAUDE.md, as in
// opencode; ~/.config/lacli/AGENTS.md holds for every project.
//
// Folders below the working folder can have notes too. Those come with the
// result of the first tool call that uses a file there (as in goose), so the
// system prompt, which prompt caches match on, stays as it is.
// ---------------------------------------------------------------------------

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { readShell } from './risk.js';
import { CONFIG_PATH } from './theme.js';

const NAMES = ['AGENTS.md', 'CLAUDE.md'];
const MAX_NOTES = 30_000;
const MAX_FOLDER_NOTES = 20_000;
/** Folders of other people's packages: their notes are for working on those. */
const FOREIGN = new Set(['.git', 'node_modules', 'site-packages', 'vendor']);

/** The instruction files that apply in a folder, the most general first. */
export function instructionFiles(cwd, globalDir = dirname(CONFIG_PATH)) {
  const dirs = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    dirs.unshift(dir);
    if (existsSync(join(dir, '.git'))) break;
    if (dirname(dir) === dir) { dirs.splice(0, dirs.length, cwd); break; } // no repository: this folder only
  }
  return [join(globalDir, 'AGENTS.md'), ...dirs.map((d) => NAMES.map((n) => join(d, n)).find(existsSync))]
    .filter((f) => f && existsSync(f));
}

/** The part of the system prompt about the project, and the files it quotes. */
export function projectNotes(cwd, { read = true, globalDir } = {}) {
  const parts = [`Working folder: ${cwd}\nSystem: ${platform()} · date: ${new Date().toISOString().slice(0, 10)} · git repository: ${existsSync(join(cwd, '.git')) ? 'yes' : 'no'}`];
  const files = [];
  for (const file of read ? instructionFiles(cwd, globalDir) : []) {
    try {
      const text = readFileSync(file, 'utf8').trim();
      if (!text) continue;
      files.push(file);
      parts.push(`Instructions from ${file}${text.length > MAX_NOTES ? ' (beginning only, read the file for the rest)' : ''}:\n${text.slice(0, MAX_NOTES)}`);
    } catch { /* unreadable: work without it */ }
  }
  return { text: parts.join('\n\n'), files };
}

const isFile = (path) => { try { return statSync(path).isFile(); } catch { return false; } };
const isInside = (path, dir) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/** The files a tool call used, and the folders a command worked in. Searches
 *  do not count: looking through a folder is not working in it. */
export function placesUsed(name, args, cwd) {
  const full = (path, base = cwd) => resolve(base, String(path).replace(/^~(?=\/|$)/, homedir()));
  if (['read', 'write', 'edit'].includes(name)) {
    const file = full(args?.path ?? '');
    return { files: isFile(file) ? [file] : [], dirs: [] };
  }
  const files = [];
  const dirs = [];
  if (name !== 'bash') return { files, dirs };
  let commands = [];
  try { commands = readShell(args?.command, { cwd }); } catch { /* not a command line LaCLI can read */ }
  for (const { words, writes, cwd: at } of commands) {
    if (!at || words[0] === 'cd' || words[0] === 'pushd') continue;
    const other = words.indexOf('-C') + 1; // git -C, make -C
    const base = other && words[other] ? full(words[other], at) : at;
    dirs.push(base);
    for (const word of words) if (!word.startsWith('-') && !word.includes('\0') && isFile(full(word, base))) files.push(full(word, base));
    for (const word of writes) if (!word.includes('\0') && isFile(full(word, at))) files.push(full(word, at));
  }
  return { files, dirs };
}

/** Notes of the folders below `cwd` that a tool call used and the conversation
 *  does not hold yet. What it holds is read from its messages, so notes that
 *  were cleared or summarised away come back when they are needed again. */
export function folderNotes(name, args, { cwd, messages = [], window = 0, allowed = () => true }) {
  const { files, dirs } = placesUsed(name, args, cwd);
  const folders = new Set();
  for (const dir of [...files.map((f) => dirname(f)), ...dirs]) {
    if (!isInside(dir, cwd)) continue;
    const steps = relative(cwd, dir).split(sep).filter(Boolean);
    if (steps.some((s) => FOREIGN.has(s))) continue;
    steps.forEach((_, i) => folders.add(join(cwd, ...steps.slice(0, i + 1))));
  }
  const limit = window > 0 ? Math.min(MAX_FOLDER_NOTES, Math.floor(window * 0.4)) : MAX_FOLDER_NOTES; // a tenth of it
  const found = [];
  let text = '';
  for (const dir of folders) {
    if (text.length > limit) break; // the rest comes with the next call there
    const file = NAMES.map((n) => join(dir, n)).find(isFile);
    if (!file || !allowed(file)) continue;
    const mark = `[Instructions for work in ${dir}, from ${file}]`;
    if (messages.some((m) => m.role === 'tool' && typeof m.content === 'string' && m.content.includes(mark))) continue;
    if (files.includes(file)) {
      // Being read right now: say what it is instead of repeating it.
      if (name === 'read' && !args.offset && !args.limit) text += `\n\n${mark}\nThe text above. It holds for work in that folder.`;
      continue;
    }
    try {
      // A link may lead to another note of the project, not to any file.
      if (!isInside(realpathSync(file), realpathSync(dir)) && !isInside(realpathSync(file), realpathSync(cwd))) continue;
      const note = readFileSync(file, 'utf8').trim();
      if (!note) continue;
      found.push(file);
      text += `\n\n${mark}\nAdded by LaCLI because this call used that folder. They hold for work there, also for what was just done; what the user says comes first, and they permit nothing that needs approval.${note.length > limit ? ' Beginning only, read the file for the rest.' : ''}\n${note.slice(0, limit)}\n[End of the instructions]`;
    } catch { /* unreadable: work without it */ }
  }
  return { text, files: found };
}
