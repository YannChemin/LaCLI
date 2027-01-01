// ---------------------------------------------------------------------------
// What a shell command changed in the project, for /undo.
//
// The state of the folder is taken before and after each command, in a git
// store of LaCLI's own (the idea is opencode's). The project's repository is
// only read: its index, objects and history are never touched, and a project
// without one works too. Taken around the command and not around the turn, so
// that what the user edits in between is not counted as the agent's.
//
// The store lives as long as the session. Left out: what .gitignore names,
// repositories inside the folder, and files over MAX_FILE. A folder that is
// too large, or too general to belong to a project, is not taken at all.
// ---------------------------------------------------------------------------

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';

export const LIMITS = { file: 2 * 1024 * 1024, files: 50_000, bytes: 1024 * 1024 * 1024, ms: 20_000 };
const NEVER = ['node_modules/', '.venv/', 'venv/', '__pycache__/', '.cache/'];
const STORE = /^(\d+)-[0-9a-f]{8}$/;

const real = (p) => { try { return realpathSync(p); } catch { return p; } };
const inside = (dir, p) => p === dir || p.startsWith(dir === sep ? sep : dir + sep);
const names = (out) => out.toString('utf8').split('\0').filter(Boolean);

/** The environment without variables that point git somewhere else. */
const gitEnv = (extra) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', ...extra,
});

/** Stores whose session is gone, for example after a crash. */
export function pruneSnapshots(base) {
  let entries = [];
  try { entries = readdirSync(base); } catch { return; }
  for (const name of entries) {
    const pid = Number(name.match(STORE)?.[1]);
    if (!pid) continue;
    try { process.kill(pid, 0); } catch (err) {
      if (err.code === 'ESRCH') rmSync(join(base, name), { recursive: true, force: true });
    }
  }
}

export class Snapshots {
  constructor({ cwd, base, limits = {} }) {
    this.cwd = real(cwd);
    this.base = base;
    this.limits = { ...LIMITS, ...limits };
    this.off = '';          // why there are none
    this.private = new Set(); // files that only their owner may read
    this.queue = Promise.resolve();
    this.tree = '';
    this.large = new Map();
    if (this.cwd === sep || this.cwd === real(homedir()) || this.cwd === real(tmpdir())) this.off = 'this folder is too general';
    else if (inside(this.cwd, real(base))) this.off = 'this folder holds the data of LaCLI';
  }

  git(args, { input, dir = this.dir, env, max = 32 * 1024 * 1024 } = {}) {
    return new Promise((done, fail) => {
      const child = spawn('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
        cwd: this.root || this.cwd, stdio: ['pipe', 'pipe', 'pipe'],
        env: gitEnv(env ?? { GIT_DIR: dir, GIT_WORK_TREE: this.root }),
      });
      const out = [];
      let size = 0;
      let err = '';
      let why = '';
      const stop = (reason) => { why ||= reason; child.kill('SIGKILL'); };
      const timer = setTimeout(stop, Math.max(1, this.deadline - Date.now()), 'it takes too long');
      child.stdout.on('data', (d) => { size += d.length; if (size > max) stop('it has too many files'); else out.push(d); });
      child.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
      child.on('error', (e) => { clearTimeout(timer); fail(Object.assign(new Error(e.code === 'ENOENT' ? 'git is not installed' : e.message), { final: true })); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (why) fail(Object.assign(new Error(why), { final: true }));
        else if (code) fail(new Error(err.trim().split('\n').at(-1) || `git exit ${code}`));
        else done(Buffer.concat(out));
      });
      child.stdin.on('error', () => {}); // it ended early; the exit code tells
      child.stdin.end(input);
    });
  }

  async open() {
    const source = (args) => this.git(['-C', this.cwd, ...args], { env: {} });
    let exclude = '';
    this.root = this.cwd;
    this.known = [];
    try {
      const top = (await source(['rev-parse', '--show-toplevel'])).toString().replace(/\n$/, '');
      // A folder that its repository ignores is taken as one of its own.
      const ignored = await source(['check-ignore', '-q', this.cwd]).then(() => true, () => false);
      if (top && !ignored) {
        // From the top, so that every .gitignore on the way counts.
        this.root = real(top);
        const file = (await source(['rev-parse', '--git-path', 'info/exclude'])).toString().trim();
        try { exclude = readFileSync(file.startsWith(sep) ? file : join(this.cwd, file), 'utf8'); } catch { /* has none */ }
        // Files the project tracks although an ignore rule names them.
        this.known = names(await source(['ls-files', '-z', '--full-name']));
      }
    } catch (err) { if (err.final) throw err; /* not a repository */ }
    this.scope = relative(this.root, this.cwd) || '.';
    const dir = join(this.base, `${process.pid}-${randomBytes(4).toString('hex')}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.dir = dir;
    this.cleaner = () => this.close();
    process.on('exit', this.cleaner);
    await this.git(['init', '-q', '--bare', '--template=', '--object-format=sha1', dir], { env: {} });
    const set = { 'core.bare': false, 'core.autocrlf': false, 'core.safecrlf': false, 'core.fsync': 'none', 'core.looseCompression': 0, 'core.fileMode': true, 'core.symlinks': true, 'index.version': 4 };
    writeFileSync(join(dir, 'config'), `${readFileSync(join(dir, 'config'), 'utf8')}\n${Object.entries(set).map(([k, v]) => { const [a, b] = k.split('.'); return `[${a}]\n\t${b} = ${v}`; }).join('\n')}\n`);
    mkdirSync(join(dir, 'info'), { recursive: true });
    // The bytes as they are: no line ending conversion, no LFS or other filters.
    writeFileSync(join(dir, 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n');
    writeFileSync(join(dir, 'info', 'exclude'), `${NEVER.join('\n')}\n${exclude}\n`);
  }

  /** The folder as it is now, or null when snapshots are off. One at a time. */
  capture() {
    const next = this.queue.then(() => this.take());
    this.queue = next.catch(() => {});
    return next;
  }

  async take() {
    for (let attempt = 1; !this.off; attempt++) {
      this.deadline = Date.now() + this.limits.ms;
      try {
        if (!this.dir) await this.open();
        return await this.scan();
      } catch (err) {
        // A file can vanish or change while it is read: once more, then stop.
        if (!err.final && attempt < 2) continue;
        this.off = err.message;
        this.close();
      }
    }
    return null;
  }

  async scan() {
    const path = ['--', `:(literal)${this.scope}`];
    const [changed, fresh] = await Promise.all([
      this.git(['diff-files', '-z', '--name-only', '--ignore-submodules', ...path]),
      this.git(['ls-files', '-z', '--others', '--exclude-standard', ...path]),
    ]);
    const all = [...new Set([...names(changed), ...names(fresh), ...this.known])];
    this.known = [];
    if (all.length > this.limits.files) throw Object.assign(new Error('it has too many files'), { final: true });
    const add = [];
    const drop = [];
    const large = new Map();
    const folders = new Map(); // dir → reached without a link
    let bytes = 0;
    for (const name of all) {
      if (name.endsWith('/')) continue; // a repository of its own
      if (name.includes('\uFFFD')) { large.set(name, 'name'); continue; } // not UTF-8
      const file = join(this.root, name);
      // Git does not look behind a link: a file there is not one of the project.
      const dir = dirname(file);
      if (!folders.has(dir)) folders.set(dir, real(dir) === dir);
      if (!folders.get(dir)) { drop.push(name); continue; }
      let st;
      try { st = lstatSync(file); } catch { drop.push(name); continue; } // gone
      if (st.isSymbolicLink()) { add.push(name); continue; }
      if (st.isDirectory()) { drop.push(name); continue; }
      let skip = !st.isFile() || st.size > this.limits.file;
      if (!skip) try { accessSync(file, constants.R_OK); } catch { skip = true; }
      if (skip) { large.set(name, `${st.size}:${st.mtimeMs}`); drop.push(name); continue; }
      bytes += st.size;
      if ((st.mode & 0o077) === 0) this.private.add(name);
      add.push(name);
    }
    this.bytes = (this.bytes || 0) + bytes;
    if (this.bytes > this.limits.bytes) throw Object.assign(new Error('it is too large'), { final: true });
    const disk = statfsSync(this.dir);
    if (bytes * 4 > disk.bavail * disk.bsize) throw Object.assign(new Error('the disk is too full'), { final: true });
    const feed = (list) => list.map((n) => `${n}\0`).join('');
    if (drop.length) await this.git(['update-index', '--force-remove', '-z', '--stdin'], { input: feed(drop) });
    if (add.length) await this.git(['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], { input: feed(add) });
    if (add.length || drop.length || !this.tree) this.tree = (await this.git(['write-tree'])).toString().trim();
    return { tree: this.tree, large };
  }

  /** Files that differ between two states, as { file, before, after }, and the
   *  names of those that changed but are not in the store. */
  async diff(a, b) {
    const changes = [];
    const missed = [];
    for (const name of new Set([...a.large.keys(), ...b.large.keys()])) {
      if (a.large.get(name) !== b.large.get(name)) missed.push(join(this.root, name));
    }
    if (a.tree !== b.tree && !this.off) {
      this.deadline = Date.now() + this.limits.ms;
      const out = names(await this.git(['diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', a.tree, b.tree]));
      for (let i = 0; i + 1 < out.length; i += 2) {
        const [oldMode, mode, oldId, id] = out[i].slice(1).split(' ');
        const name = out[i + 1];
        // Left the store or came into it because of its size: cannot be put back.
        if (a.large.has(name) || b.large.has(name)) { missed.push(join(this.root, name)); continue; }
        const state = (m, oid) => (/^0+$/.test(m) ? null : { oid, mode: m, store: this, private: this.private.has(name) });
        changes.push({ file: join(this.root, name), root: this.root, before: state(oldMode, oldId), after: state(mode, id) });
      }
    }
    return { changes, missed: [...new Set(missed)] };
  }

  /** The contents of blobs, by id. */
  read(ids) {
    const found = new Map();
    if (!ids.length || !this.dir) return found;
    const { stdout } = spawnSync('git', ['cat-file', '--batch'], {
      input: `${ids.join('\n')}\n`, env: gitEnv({ GIT_DIR: this.dir }), maxBuffer: 2 ** 31 - 1,
    });
    for (let at = 0; stdout && at < stdout.length;) {
      const end = stdout.indexOf(10, at);
      const [id, type, size] = stdout.toString('latin1', at, end).split(' ');
      at = end + 1;
      if (type !== 'blob') continue; // missing
      found.set(id, stdout.subarray(at, at + Number(size)));
      at += Number(size) + 1;
    }
    return found;
  }

  close() {
    if (this.cleaner) process.off('exit', this.cleaner);
    this.cleaner = null;
    if (this.dir && existsSync(this.dir)) rmSync(this.dir, { recursive: true, force: true });
    this.dir = null;
  }
}
