// ---------------------------------------------------------------------------
// lacli -p: one request without a screen, for scripts, cron and pipes.
// The answer goes to stdout, everything else to stderr. Nobody can approve
// anything, so what needs approval is refused (use --auto to let it work).
// ---------------------------------------------------------------------------

const plain = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');

/** Stands in for the Renderer. */
export class PlainRenderer {
  constructor({ out = process.stdout, err = process.stderr } = {}) {
    this.out = out;
    this.err = err;
    this.open = false; // an answer is being written
  }

  beginStream() { this.open = true; this.last = ''; }
  streamChunk(text) { this.out.write(text); this.last = text; }
  endStream() {
    if (this.open && !this.last.endsWith('\n')) this.out.write('\n');
    this.open = false;
  }

  note(line) { if (plain(line).trim()) this.err.write(`${plain(line)}\n`); }
  append(lines) { for (const l of lines) this.note(l); }
  appendText(text) { this.note(text); }
  appendTool(summary) { this.note(summary); }
}
for (const name of ['setBusy', 'setStatus', 'setPrompt', 'setCompletion', 'draw', 'repaintAll', 'setTheme', 'setDetails', 'clearTranscript']) {
  PlainRenderer.prototype[name] = () => {};
}

// A job that never ends (a server) must not keep the program open for ever.
const WAIT_LIMIT = 30 * 60_000;

/** Returns the exit status: 0 done, 1 failed, 2 stopped before the end because
 *  the run needs a decision or made no progress. */
export async function runHeadless(app, prompt, { goal = false, check } = {}) {
  // Nobody would see that a guard is missing.
  if (!app.sayHooks()) return 1;
  await app.loadSession();
  await app.onSubmit(prompt, { goal, check });
  const end = Date.now() + WAIT_LIMIT;
  const busy = () => app.running || app.commandBusy || app.queuedInputs.length || app.liveNotices().some((n) => n.wake && !n.held)
    || (app.jobs.running().some((j) => j.epoch === app.jobEpoch) && Date.now() < end);
  while (busy()) await new Promise((r) => { setTimeout(r, 100); });
  if (app.hooksBusy) await app.hooksBusy;
  app.saveSession();
  for (const j of app.jobs.running()) process.stderr.write(`job ${j.id} is still running (stop it with: kill -- -${j.pid})\n`);
  if (app.failed) return 1;
  return app.run || app.pausedRun ? 2 : 0;
}
