// ---------------------------------------------------------------------------
// /undo: put back the files that the write and edit tools changed.
//
// One step per message of the user (a whole unattended run is one step). The
// text of a file is kept the first time it is changed in a step. Changes made
// by shell commands are not seen here; that is what git is for. Kept in
// memory, so it ends with the session.
// ---------------------------------------------------------------------------

import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const MAX_STEPS = 20;
const MAX_FILE = 5 * 1024 * 1024;

const read = (file) => (existsSync(file) ? readFileSync(file) : null);
const same = (a, b) => (a === null || b === null ? a === b : a.equals(b));

export class Undo {
  constructor() { this.steps = []; }

  begin(label) {
    if (this.steps.at(-1)?.files.size === 0) this.steps.pop();
    this.steps.push({ label: String(label || ''), files: new Map() });
    if (this.steps.length > MAX_STEPS) this.steps.shift();
  }

  /** Before a file is changed. */
  keep(cwd, path, label) {
    try {
      if (!path) return;
      if (!this.steps.length) this.begin(label);
      const file = resolve(cwd, path);
      const { files } = this.steps.at(-1);
      if (files.has(file) || (existsSync(file) && statSync(file).size > MAX_FILE)) return;
      files.set(file, { before: read(file), after: null });
    } catch { /* unreadable: the tool will say so */ }
  }

  /** After it was changed: what the file looks like when nobody else touched it. */
  written(cwd, path) {
    try {
      const entry = path && this.steps.at(-1)?.files.get(resolve(cwd, path));
      if (entry) entry.after = read(resolve(cwd, path));
    } catch { /* counts as changed by someone else */ }
  }

  /** Put the last step back. A file changed since by something else is left alone. */
  back() {
    while (this.steps.length && ![...this.steps.at(-1).files.values()].some((e) => !same(e.before, e.after))) this.steps.pop();
    const step = this.steps.pop();
    if (!step) return null;
    const out = { label: step.label, restored: [], removed: [], skipped: [] };
    for (const [file, { before, after }] of step.files) {
      try {
        if (same(before, after)) continue;
        if (!same(read(file), after)) out.skipped.push(file);
        else if (before === null) { rmSync(file); out.removed.push(file); } else { writeFileSync(file, before); out.restored.push(file); }
      } catch { out.skipped.push(file); }
    }
    return out;
  }
}
