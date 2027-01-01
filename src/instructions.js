// ---------------------------------------------------------------------------
// What the model is told about the project: where it is, and the notes the
// project keeps for agents. Each folder from the top of the repository down to
// the working folder may have one file, AGENTS.md before CLAUDE.md, as in
// opencode; ~/.config/lacli/AGENTS.md holds for every project.
// ---------------------------------------------------------------------------

import { existsSync, readFileSync } from 'node:fs';
import { platform } from 'node:os';
import { dirname, join } from 'node:path';

import { CONFIG_PATH } from './theme.js';

const NAMES = ['AGENTS.md', 'CLAUDE.md'];
const MAX_NOTES = 30_000;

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
