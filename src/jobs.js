// ---------------------------------------------------------------------------
// Shell jobs: every `bash` call runs here, in its own process group, with its
// output going to a log file. A command that outlasts its wait is not killed:
// it becomes a numbered background job, and `onEnd` fires when it finishes, so
// the app can wake the agent. The model only exists while a request runs, so
// something else has to do the waiting.
//
// Background jobs also report to MetaMonitor when it is installed:
// https://github.com/YannChemin/MetaMonitor
// ---------------------------------------------------------------------------

import { spawn } from 'node:child_process';
import {
  closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, readdirSync,
  renameSync, rmSync, rmdirSync, statSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const TICK_MS = 1000;
const LINGER_GRACE_MS = 150;            // children still exiting are not a job
const KILL_GRACE_MS = 3000;             // SIGTERM, then SIGKILL
const MAX_LOG_BYTES = 1024 ** 3;        // a runaway writer must not fill the disk
const LOG_KEEP_MS = 14 * 24 * 3600_000;

export function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

/** Read a log without loading it whole: the start says what ran, the end says
 *  how it went, so an oversized log keeps both. */
export function readLog(file, max = 20_000) {
  let fd;
  try { fd = openSync(file, 'r'); } catch { return { text: '', omitted: 0 }; }
  try {
    const { size } = fstatSync(fd);
    const chunk = (pos, len) => {
      const buf = Buffer.alloc(len);
      return buf.subarray(0, readSync(fd, buf, 0, len, pos)).toString('utf8');
    };
    if (size <= max) return { text: chunk(0, size), omitted: 0 };
    const head = Math.floor(max / 4);
    const tail = max - head;
    const omitted = size - max;
    return {
      text: `${chunk(0, head)}\n… [${omitted} bytes omitted; full log: ${file}]\n${chunk(size - tail, tail)}`,
      omitted,
    };
  } finally { closeSync(fd); }
}

export function lastLines(file, lines = 20, max = 4000) {
  let fd;
  try { fd = openSync(file, 'r'); } catch { return ''; }
  try {
    const { size } = fstatSync(fd);
    const len = Math.min(size, max);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } finally { closeSync(fd); }
}

/** MetaMonitor's slot folder, or null when MetaMonitor is not in use. */
export function metaMonitorSlots(env = process.env) {
  const spool = env.METAMONITOR_SPOOL
    || join(env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`, 'metamonitor');
  const slots = join(spool, 'slots');
  return existsSync(slots) ? slots : null;
}

/** Write one MetaMonitor slot. Best effort: reporting never disturbs the work. */
export function writeSlot(slotDir, id, slot) {
  if (!slotDir) return;
  try {
    const tmp = join(slotDir, `.${id}.tmp`);
    writeFileSync(tmp, JSON.stringify(slot));
    renameSync(tmp, join(slotDir, id));
  } catch { /* MetaMonitor or its folder is gone */ }
}

export class JobManager {
  constructor({
    dir, onEnd = null, onQuiet = null, slotDir = null, quietMs = 5 * 60_000,
  }) {
    this.dir = dir;
    this.onEnd = onEnd;
    this.onQuiet = onQuiet;
    this.slotDir = slotDir;
    this.quietMs = quietMs;
    this.active = new Set(); // every live command, foreground ones included
    this.jobs = new Map();   // background jobs by number, finished ones too
    this.seq = 0;
    this.timer = null;
  }

  /** Drop logs of old sessions. Only touches `<root>/<session>/job-*.log`. */
  static prune(root, now = Date.now()) {
    let sessions;
    try { sessions = readdirSync(root); } catch { return; }
    for (const s of sessions) {
      try {
        for (const f of readdirSync(join(root, s))) {
          const file = join(root, s, f);
          if (/^job-\d+\.log$/.test(f) && now - statSync(file).mtimeMs > LOG_KEEP_MS) rmSync(file);
        }
        rmdirSync(join(root, s)); // only succeeds once empty
      } catch { /* still in use, or not ours */ }
    }
  }

  get(id) { return this.jobs.get(Number(id)); }
  list() { return [...this.jobs.values()]; }
  running() { return this.list().filter((j) => !j.ended); }

  start(command, { cwd = process.cwd(), goal = '', epoch = 0 } = {}) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const seq = ++this.seq;
    const job = {
      id: null, command, goal, epoch,
      log: join(this.dir, `job-${seq}.log`),
      started: Date.now(), ended: 0,
      code: null, signal: null, error: null, stopped: null,
      lingering: false, reported: false, checkedIn: false,
      size: 0, lastOutput: Date.now(), slotText: '', waiters: new Set(),
    };
    const fd = openSync(job.log, 'w', 0o600);
    try {
      // Its own session: the whole tree can be stopped at once, and nothing in
      // it can read keys from LaCLI's terminal.
      job.proc = spawn('bash', ['-c', command], {
        cwd, detached: true, stdio: ['ignore', fd, fd],
        env: { ...process.env, PAGER: 'cat' },
      });
    } finally { closeSync(fd); }
    job.pid = job.proc.pid;
    this.active.add(job);
    job.proc.on('error', (err) => { job.error = err.message; this._finish(job); });
    job.proc.on('exit', (code, signal) => this._exited(job, code, signal));
    this.timer ??= setInterval(() => this._tick(), TICK_MS);
    return job;
  }

  /** Give a command its number; from here on its end is announced. */
  toBackground(job) {
    if (job.id == null) {
      job.id = this.jobs.size + 1;
      this.jobs.set(job.id, job);
      this._slot(job);
    }
    return job;
  }

  /** Wait for the command. Resolves 'ended', 'lingering' (the shell is gone
   *  but processes it started are not), 'timeout' or 'aborted'. */
  wait(job, ms, signal = null) {
    if (job.ended) return Promise.resolve('ended');
    if (signal?.aborted) return Promise.resolve('aborted');
    return new Promise((resolve) => {
      const settle = (why) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        job.waiters.delete(settle);
        resolve(why);
      };
      const onAbort = () => settle('aborted');
      const timer = setTimeout(() => settle('timeout'), ms);
      signal?.addEventListener('abort', onAbort, { once: true });
      job.waiters.add(settle);
    });
  }

  /** Stop the whole process group: SIGTERM first, SIGKILL if it stays. */
  async kill(job, by = 'agent') {
    if (job.ended) return;
    job.stopped = by;
    this._signal(job, 'SIGTERM');
    if (await this.wait(job, KILL_GRACE_MS) === 'timeout') {
      this._signal(job, 'SIGKILL');
      await this.wait(job, KILL_GRACE_MS);
    }
  }

  /** Remove the log of a finished foreground command nobody will ask about. */
  discard(job) {
    if (job.id == null) rmSync(job.log, { force: true });
  }

  describe(job) {
    const took = formatDuration((job.ended || Date.now()) - job.started);
    if (!job.ended) return `running for ${took}`;
    if (job.stopped === 'log-limit') return `stopped by LaCLI after ${took}: its output passed 1 GB`;
    if (job.stopped) return `stopped by the ${job.stopped} after ${took}`;
    if (job.error) return `failed to start: ${job.error}`;
    return `finished: ${job.signal ? `killed by ${job.signal}` : `exit ${job.code}`} after ${took}`;
  }

  _signal(job, sig) {
    try { process.kill(-job.pid, sig); } catch { /* already gone */ }
  }

  _groupAlive(job) {
    try { process.kill(-job.pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
  }

  _exited(job, code, signal) {
    job.code = code;
    job.signal = signal;
    if (!this._groupAlive(job)) { this._finish(job); return; }
    // `server &` returns at once and leaves the server behind. Follow the
    // group instead of losing it; the tick notices when it is gone.
    setTimeout(() => {
      if (job.ended) return;
      if (!this._groupAlive(job)) { this._finish(job); return; }
      job.lingering = true;
      // A numbered job is already being followed to its real end.
      if (job.id == null) for (const settle of [...job.waiters]) settle('lingering');
    }, LINGER_GRACE_MS);
  }

  _finish(job) {
    if (job.ended) return;
    job.ended = Date.now();
    this.active.delete(job);
    if (!this.active.size) { clearInterval(this.timer); this.timer = null; }
    // Whoever is waiting reads the result directly, so it is not news later.
    // A stop by the user or by the log limit is news all the same.
    if (job.waiters.size && (!job.stopped || job.stopped === 'agent')) job.reported = true;
    for (const settle of [...job.waiters]) settle('ended');
    if (job.id == null) return;
    this._slot(job);
    if (!job.reported) this.onEnd?.(job);
  }

  _tick() {
    for (const job of [...this.active]) {
      if (job.lingering && !this._groupAlive(job)) { this._finish(job); continue; }
      let size = job.size;
      try { size = statSync(job.log).size; } catch { /* log removed by hand */ }
      if (size !== job.size) { job.size = size; job.lastOutput = Date.now(); }
      if (size > MAX_LOG_BYTES && !job.stopped) this.kill(job, 'log-limit');
      if (job.id == null) continue;
      this._slot(job);
      if (!job.checkedIn && Date.now() - job.lastOutput >= this.quietMs) {
        job.checkedIn = true; // once per job, whether or not anyone listens
        this.onQuiet?.(job);
      }
    }
  }

  /** One MetaMonitor slot per background job. Best effort by design. */
  _slot(job) {
    if (!this.slotDir) return;
    const last = lastLines(job.log, 1, 400).replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
    const pct = [...last.matchAll(/(\d{1,3}(?:\.\d+)?)\s?%/g)].map((m) => Number(m[1])).pop();
    const slot = {
      name: `LaCLI job ${job.id}: ${job.command.replace(/\s+/g, ' ').slice(0, 60)}`,
      detail: (job.ended ? this.describe(job) : last).slice(0, 120),
      state: !job.ended ? 'running' : (job.code === 0 && !job.stopped ? 'done' : 'failed'),
    };
    if (job.ended && slot.state === 'done') slot.percent = 100;
    else if (pct <= 100) slot.percent = pct;
    if (!job.ended && !job.lingering) slot.pid = job.pid;
    const text = JSON.stringify(slot);
    // An unchanged slot still needs a sign of life now and then.
    if (text === job.slotText && Date.now() - job.slotAt < 60_000) return;
    job.slotText = text;
    job.slotAt = Date.now();
    writeSlot(this.slotDir, `lacli-${process.pid}-job${job.id}`, slot);
  }
}
