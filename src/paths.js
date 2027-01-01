// ---------------------------------------------------------------------------
// What a path means. The tools, the approval rules, /undo, the hooks and the
// folder notes all have to agree on which file a call is about, so they all
// ask here.
// ---------------------------------------------------------------------------

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

/** `~`, `~/x`, `$HOME`, `$HOME/x` → below the home folder; others unchanged. */
export function expandHome(path) {
  return String(path ?? '').replace(/^(~|\$HOME)(?=\/|$)/, () => homedir());
}

/** The absolute path that `path` means for somebody working in `cwd`. */
export const resolveFrom = (cwd, path) => resolve(cwd, expandHome(path));

/** Where an absolute path really leads: a link inside the project may point
 *  out of it. The part that does not exist yet is kept as it is. */
export function realPath(path) {
  for (let dir = path, rest = ''; ; rest = join(basename(dir), rest), dir = dirname(dir)) {
    try { return join(realpathSync(dir), rest).replace(/(.)\/$/, '$1'); } catch { /* not there yet: try its parent */ }
    if (dirname(dir) === dir) return path;
  }
}

/** True when `path` is `dir` itself or lives under it. Both are followed to
 *  the real file, so a `..` that climbs out or a link that leads elsewhere is
 *  seen for what it is. */
export function pathIsInsideDir(dir, path, cwd = process.cwd()) {
  const base = realPath(resolveFrom(cwd, dir || '.'));
  const target = realPath(resolveFrom(cwd, path));
  const rel = relative(base, target);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..');
}
