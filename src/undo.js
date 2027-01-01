// ---------------------------------------------------------------------------
// /undo and /redo: put back the files that the agent changed.
//
// One step per message of the user (a whole unattended run is one step). For
// each file a step holds the state before its first change and after its last:
// from the write and edit tools directly, from shell commands by snapshots
// (src/snapshot.js). A state is the git blob id and mode, or null for no file,
// so that a file can be compared without asking git.
//
// A file that does not look the way the agent left it belongs to someone else
// by now and is left alone. Kept in memory, so it ends with the session.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
  chmodSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { resolveFrom } from './paths.js';

const MAX_STEPS = 20;
const MAX_FILE = 5 * 1024 * 1024;
const LINK = '120000';

const blobId = (data) => createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
const same = (a, b) => (a === null || b === null ? a === b : a.oid === b.oid && a.mode === b.mode);

/** A file as it is now; null when there is none. Throws when it cannot be read. */
function stateOf(file) {
  let st;
  try { st = lstatSync(file); } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
  if (st.isDirectory()) return null;
  if (!st.isSymbolicLink() && (!st.isFile() || st.size > MAX_FILE)) throw new Error('not kept');
  const data = st.isSymbolicLink() ? readlinkSync(file, { encoding: 'buffer' }) : readFileSync(file);
  return { oid: blobId(data), mode: st.isSymbolicLink() ? LINK : st.mode & 0o100 ? '100755' : '100644', data, private: (st.mode & 0o077) === 0 };
}

/** The real place of a file that may not exist yet: one name for each file. */
function canonical(file) {
  try { return realpathSync(file); } catch {
    const dir = dirname(file);
    return dir === file ? file : join(canonical(dir), basename(file));
  }
}

/** True while no folder above the file has become a link to elsewhere. */
const inPlace = (file) => canonical(dirname(file)) === dirname(file);

const now = (file) => (inPlace(file) ? stateOf(file) : null);

export class Undo {
  constructor() { this.steps = []; this.undone = []; }

  begin(label) {
    const last = this.steps.at(-1);
    if (last && !last.files.size && !last.missed.size) this.steps.pop();
    this.steps.push({ label: String(label || ''), files: new Map(), missed: new Set() });
    if (this.steps.length > MAX_STEPS) this.steps.shift();
  }

  /** The agent changed a file from one state to another. */
  record({ file, before, after }, label) {
    if (same(before, after)) return;
    if (!this.steps.length) this.begin(label);
    this.undone = []; // what was undone no longer fits
    const { files } = this.steps.at(-1);
    const entry = files.get(file);
    if (!entry) files.set(file, { before, after, mixed: false });
    else {
      // Someone else changed it between two changes of the agent.
      if (!same(entry.after, before)) entry.mixed = true;
      entry.after = after;
    }
  }

  /** Before a tool changes one file. */
  keep(cwd, path, label) {
    this.pending = null;
    try {
      if (!path) return;
      const file = canonical(resolveFrom(cwd, path));
      this.pending = { file, before: stateOf(file), label };
    } catch { /* unreadable or too large: the tool will say so */ }
  }

  /** After it was changed. */
  written() {
    const p = this.pending;
    this.pending = null;
    if (!p) return;
    try { this.record({ file: p.file, before: p.before, after: stateOf(p.file) }, p.label); } catch { /* not kept */ }
  }

  /** What a command changed, from Snapshots.diff(). */
  command({ changes, missed }, label) {
    if (!changes.length && !missed.length) return;
    if (!this.steps.length) this.begin(label);
    for (const c of changes) this.record(c, label);
    for (const f of missed) this.steps.at(-1).missed.add(f);
  }

  /** Put the last step back. */
  back() { return this.move(this.steps, this.undone, 'after', 'before'); }

  /** Do again what back() took away. */
  forward() { return this.move(this.undone, this.steps, 'before', 'after'); }

  move(from, to, is, wanted) {
    const empty = (s) => !s.missed.size && ![...s.files.values()].some((e) => e.mixed || !same(e.before, e.after));
    while (from.length && empty(from.at(-1))) from.pop();
    const step = from.pop();
    if (!step) return null;
    to.push(step);
    const out = { label: step.label, restored: [], removed: [], skipped: [], missed: [...step.missed] };
    // Look at everything first: one change can alter how the next file looks.
    const plan = [];
    for (const [file, e] of step.files) {
      if (!e.mixed && same(e.before, e.after)) continue;
      let ok = false;
      try { ok = !e.mixed && same(now(file), e[is]); } catch { /* unreadable */ }
      if (ok) plan.push([file, e[wanted]]); else out.skipped.push(file);
    }
    const data = contents(plan.map(([, s]) => s).filter((s) => s && !s.data));
    // Files go first: where one was made, a folder may have to come back.
    for (const [file, state] of plan) {
      if (state) continue;
      try { if (inPlace(file)) unlinkSync(file); out.removed.push(file); } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') out.removed.push(file); else out.skipped.push(file);
      }
    }
    for (const [file, state] of plan) {
      if (!state) continue;
      try {
        const bytes = state.data || data.get(state.oid);
        if (!bytes) throw new Error('no longer in the store');
        put(file, state, bytes);
        out.restored.push(file);
      } catch { out.skipped.push(file); }
    }
    return out;
  }
}

/** Read what only the stores have, each store once. */
function contents(states) {
  const out = new Map();
  for (const store of new Set(states.map((s) => s.store))) {
    for (const [id, bytes] of store.read([...new Set(states.filter((s) => s.store === store).map((s) => s.oid))])) out.set(id, bytes);
  }
  return out;
}

function put(file, state, bytes) {
  const dir = dirname(file);
  // Never through a link that has taken the place of a folder.
  if (canonical(dir) !== dir) throw new Error('moved');
  mkdirSync(dir, { recursive: true });
  let st = null;
  try { st = lstatSync(file); } catch { /* not there */ }
  if (st?.isDirectory()) { rmdirSync(file); st = null; } // only an empty one
  if (st && (st.isSymbolicLink() || state.mode === LINK)) { rmSync(file); st = null; }
  if (state.mode === LINK) { symlinkSync(bytes, file); return; }
  writeFileSync(file, bytes, { mode: state.private ? 0o600 : 0o666 });
  const mode = lstatSync(file).mode & 0o777;
  const run = state.mode === '100755' ? mode | ((mode & 0o444) >> 2) : mode & ~0o111;
  if (run !== mode) chmodSync(file, run);
}
