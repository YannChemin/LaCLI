// ---------------------------------------------------------------------------
// LaCLI application: wires terminal, renderer, theme watcher, agent loop,
// commands, and session persistence.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

import { Agent, toolOutputLines } from './agent.js';
import { Approvals } from './approvals.js';
import { Compaction, WINDOWS_FILE } from './compaction.js';
import { PlainRenderer } from './headless.js';
import { projectNotes } from './instructions.js';
import { Panels } from './panels.js';
import { Runs } from './runs.js';
import { Snapshots, pruneSnapshots } from './snapshot.js';
import { Undo } from './undo.js';
import { Terminal, LineEditor } from './terminal.js';
import { Renderer, renderMarkdown } from './renderer.js';
import { detectTheme, watchGnomeTheme, paletteFromGnome, paint, RESET } from './theme.js';
import { Config, PERMISSIONS_PATH } from './config.js';
import { JobManager, metaMonitorSlots } from './jobs.js';
import { todoFileIn, findTodo, readTodo, progress } from './todo.js';
import { setMcpManager } from './tools.js';
import { buildCommands, slashCompleter, bashCompleter, exToSlash, exWrites } from './commands.js';
import { McpManager } from './mcp.js';
import { discoverSessions } from './resume.js';
import { Policy, Grants, grantsStore, parseWriteFolders } from './policy.js';

export { parseArgs, startApp } from './cli.js';
export { shrinkForSummary } from './compaction.js';

const SESSIONS_DIR = join(homedir(), '.local', 'share', 'lacli', 'sessions');
const SNAPSHOTS_DIR = join(homedir(), '.local', 'share', 'lacli', 'snapshots');
const JOBS_DIR = join(homedir(), '.local', 'share', 'lacli', 'jobs');
export class App extends Panels(Approvals(Runs(Agent(Compaction(Object))))) {
  constructor(opts = {}) {
    super();
    this.opts = opts;
    this.cwd = process.cwd();
    this.cfg = new Config();
    // Command line beats config for the window question: a flag like
    // `--context 262144` is exactly how you tell LaCLI about a server it has
    // not met. Neither is persisted: they describe this run.
    if (opts.autoCompact != null) this.cfg.autoCompact = Boolean(opts.autoCompact);
    if (opts.contextWindow) this.cfg.contextWindowOverride = Number(opts.contextWindow);
    this.mcp = new McpManager(() => this.cfg.file || {});
    setMcpManager(this.mcp);
    this.term = new Terminal({ onResize: () => this.renderer?.draw() });
    this.themeMode = opts.theme || detectTheme();
    this.palette = paletteFromGnome(this.themeMode);
    // Tool output is rolled up by default so file dumps never flood the
    // screen. Toggle with /details or Ctrl+T; config "details": true or
    // LACLI_DETAILS=1 starts expanded.
    this.details = Boolean(this.cfg.file?.details) || process.env.LACLI_DETAILS === '1';
    this.renderer = opts.headless ? new PlainRenderer() : new Renderer(this.term, { palette: this.palette, details: this.details });
    if (opts.headless) this.cfg.notify = false;
    // Default OFF so native GNOME Terminal text selection (highlight -> copy)
    // works. Turn on with Ctrl+P or /mouse on for mouse-wheel scrolling.
    this.mouse = false;
    this.editor = new LineEditor({
      history: [],
      onComplete: (value, cursor) => this.complete(value, cursor),
    });
    this.commands = buildCommands(this);
    this.commandNames = new Set(this.commands.map((c) => c.name));
    this.slashComplete = slashCompleter(this.commands, { app: this });
    this.bashComplete = bashCompleter();
    this.messages = [];
    this.sessionId = randomUUID();
    this.cfg.cacheKey = this.sessionId;
    this.abort = null;
    this.running = false;
    this.awaitingApproval = false; // modal approval owns the keyboard
    this.queuedInputs = [];        // Enter while the LLM is running queues input
    this.transcriptLog = [];
    // Background jobs (src/jobs.js). Their news waits in `notices` until the
    // next model request; when idle, news starts a turn by itself.
    JobManager.prune(JOBS_DIR);
    this.jobs = new JobManager({
      dir: join(JOBS_DIR, this.sessionId),
      slotDir: metaMonitorSlots(),
      quietMs: this.cfg.jobCheckinMinutes * 60_000,
      onEnd: (job) => this.onJobEnd(job),
      onQuiet: (job) => this.onJobQuiet(job),
    });
    this.notices = [];
    this.goal = '';            // last message typed, quoted back with results
    this.jobEpoch = 0;         // /clear and /resume leave older jobs behind
    this.autoWakes = 0;        // turns started by jobs since the last message
    this.wakePaused = false;   // Esc: nothing restarts until the user speaks
    this.commandBusy = false;
    this.run = null;           // the active run, see src/runs.js
    this.pausedRun = null;     // one that "continue" picks up again
    this.undo = new Undo();
    // What shell commands change, for /undo. Nobody can type it in `lacli -p`.
    this.snapshots = null;
    if (this.cfg.snapshots && !opts.headless) {
      pruneSnapshots(SNAPSHOTS_DIR);
      this.snapshots = new Snapshots({ cwd: this.cwd, base: SNAPSHOTS_DIR });
    }
    this.converting = null;    // set while a TODO.md is brought into the format
    this.usage = { prompt: 0, completion: 0 };
    // Context window bookkeeping (src/context.js). `reported` is what the
    // server counted for the prompt it just saw; `reportedAt` is how long the
    // transcript was then, so everything appended since is added on top of a
    // real number instead of a guess. `known` remembers what a server said
    // about a model, because the table is only a guess until it does.
    this.ctxKnown = Object.create(null);
    this.windowsFile = WINDOWS_FILE;
    this.ctx = { model: '', window: 0, source: 'unknown', reported: 0, reportedAt: 0, overhead: 0 };
    this.refreshWindow();
    this.loadNotes();
    this.sessionCandidates = [];
    this.grants = new Grants(grantsStore(opts.grantsFile || PERMISSIONS_PATH));
    if (opts.mode) this.grants.mode = opts.mode;
    /* Folders opened for writing, so edits there need no prompt. The config's
     * `"writes"` seed the live list (this session only — they already live in
     * the config), and folders granted at an ask are added to it and persisted
     * in PERMISSIONS_PATH. The working folder is offered at start (app.start) —
     * the question neither aider nor opencode asks, because both assume the
     * checkout you launched them in is yours to edit. `writePrompted` keeps it
     * to one offer per session. */
    this.configWriteFolders = parseWriteFolders(this.cfg.writeFolders);
    this.writePrompted = false;
    this.policy = new Policy({
      mode: opts.mode || this.cfg.mode,
      rules: this.cfg.permissionRules,
      grants: this.grants,
      cwd: this.cwd,
      // Both sources stay separate: `"writes"` is the project's say-so (lives in
      // the config, this session only), `grants` is this machine's, persisted.
      configWriteFolders: this.configWriteFolders,
      // An approval nobody can answer must not hang a piped or scripted run
      // (opencode Unattended, goose headless config check).
      interactive: opts.interactive != null ? opts.interactive
        : Boolean(process.stdin.isTTY && process.stdin.setRawMode),
    });
  }

  /** The instructions of the project, read once per conversation. */
  loadNotes() {
    const { text, files } = projectNotes(this.cwd, { read: this.cfg.instructions });
    this.projectNotes = text;
    this.noteFiles = files;
  }

  /** What of the hooks holds. A guard with a typing error must not look alive. */
  sayHooks() {
    const { hooks, hookErrors: wrong = [] } = this.cfg;
    const have = Object.entries(hooks || {}).filter(([, l]) => l.length).map(([m, l]) => `${l.length} ${m}`);
    if (have.length) this.renderer.appendText(paint('dim', `  hooks: ${have.join(', ')}`, this.palette));
    for (const w of wrong) this.renderer.appendText(paint('err', `  a hook in the config does not work: ${w}`, this.palette));
    return !wrong.length;
  }

  async start() {
    this.term.enter();
    this.term.hideCursor();
    this.renderer.setPrompt('', 0, { placeholder: this.placeholder() });
    this.updateStatus();

    // Live GNOME theme adaptation (mode, gtk theme, accent, font).
    this.stopThemeWatch = watchGnomeTheme((mode) => {
      if (this.themeOverride) return; // user forced a theme
      this.themeMode = mode;
      this.palette = paletteFromGnome(mode);
      this.renderer.p = this.palette;
      this.renderer.repaintAll();
      this.updateStatus();
    });

    this.term.onKey((ev) => this.onKey(ev));
    await this.loadSession();
    this.updateStatus();
    this.refreshPrompt();

    // Say out loud when the session is not in the default posture: a mode that
    // asks nothing should never be a surprise (goose warns on first-run Auto,
    // opencode prints an auto-approve notice in non-interactive runs).
    if (this.policy.mode.name !== 'guarded') {
      this.renderer.appendText(paint(
        this.policy.mode.name === 'yolo' ? 'err' : 'dim',
        `  mode: ${this.policy.mode.name} — ${this.policy.mode.note}`,
        this.palette,
      ));
    }

    if (this.grants.corrupt) {
      this.renderer.appendText(paint('err', `  ${PERMISSIONS_PATH} is unreadable — no remembered grants applied`, this.palette));
    }

    if (this.noteFiles.length) {
      this.renderer.appendText(paint('dim', `  instructions: ${this.noteFiles.join(', ')}`, this.palette));
    }
    this.sayHooks();
    this.discoverWindow();

    // Offer the folder we were launched in. aider and opencode both assume
    // the checkout you started them in is yours to edit; LaCLI asks once,
    // because a yes here is worth more than a dozen `a` answers later.
    await this.offerWorkingFolder();

    // One format for every TODO.md, so nothing else has to cope with others.
    const todoFile = findTodo(this.cwd);
    if (todoFile) await this.convertTodo(todoFile);

    if (this.opts.initialPrompt) {
      this.onSubmit(this.opts.initialPrompt, { goal: this.opts.goal, check: this.opts.check });
    }
  }

  async stop() {
    this.abort?.abort();
    // Jobs outlive LaCLI rather than losing hours of work. Say where they are,
    // here and in the session, so a resumed agent can look at the log.
    const left = this.jobs?.running() || [];
    if (left.length) {
      this.repairToolCalls();
      for (const j of left) {
        this.addNote(`[Automatic message from LaCLI] LaCLI was closed while job ${j.id} was still running (pid ${j.pid}, log ${j.log}): ${j.command}`);
      }
      this.saveSession();
    }
    this.stopThemeWatch?.();
    this.term.exit();
    this.term.write(RESET);
    this.term.showCursor();
    this.term.write('\n');
    for (const j of left) {
      this.term.write(`job ${j.id} is still running (stop it with: kill -- -${j.pid})\n  ${j.command.split('\n')[0].slice(0, 100)}\n  log: ${j.log}\n`);
    }
    process.exit(0);
  }

  placeholder() {
    if (this.awaitingApproval) return 'waiting for approval — y a n t s or ctrl+a';
    // Provider/model live in the status line right below the prompt; keep
    // the placeholder short so it does not repeat them.
    return this.cfg.zen ? '' : 'ask anything — /help for commands';
  }

  updateStatus() {
    if (this.cfg.zen) { this.renderer.setStatus(''); return; }
    const model = this.cfg.modelId || 'no model';
    const tokens = this.usage.prompt + this.usage.completion;
    const tokenStr = tokens ? ` · ${tokens} tok` : '';
    // How full the model's window is, once it is worth watching: this is what
    // auto-compact acts on, so the number that fired has to be visible.
    let ctxStr = '';
    if (this.cfg.autoCompact) {
      const pct = Math.round(this.contextFill() * 100);
      if (pct >= 25) ctxStr = ` · ${pct}% ctx`;
    }
    // What may happen without a question is always in sight.
    let approve = ` · ${this.policy.mode.name}`;
    if (this.policy.skippedTurn) approve += ' · skipping';
    if (this.run) {
      const { done, total } = this.run.file ? progress(readTodo(this.run.file)) : { total: 0 };
      approve += ` · ${this.run.kind === 'goal' ? 'goal' : 'TODO'}${total ? ` ${done}/${total}` : ''}${
        this.run.waiting ? ' waiting for you' : this.run.unattended ? ' unattended' : ''}`;
    } else if (this.pausedRun) approve += ' · run paused';
    const nJobs = this.jobs?.running().length || 0;
    if (nJobs) approve += ` · ${nJobs} job${nJobs > 1 ? 's' : ''} running`;
    const details = this.details ? ' · details' : '';
    const mouse = this.mouse ? '' : ' · select';
    this.renderer.setStatus(
      `${this.cfg.provider} · ${model} · ${this.themeMode}${tokenStr}${ctxStr}${approve}${details}${mouse}`,
    );
  }

  onKey(ev) {
    // Ctrl+A accepts everything from here on. While a question is pending the
    // modal listeners own the keyboard and handle the key themselves, because
    // there it also has to answer the question.
    if (ev.key === 'ctrl-a' && !this.awaitingApproval) { this.toggleAcceptAll(); return; }

    // During a y/N authorization the dedicated approval listener owns the
    // keyboard: no prompt editing, scrolling or shortcuts until y or n.
    if (this.awaitingApproval) return;

    // Scrolling works at all times, including while the agent runs.
    if (this.handleScroll(ev.key)) return;
    // Roll up / expand tool details at any time, even while the agent runs.
    if (ev.key === 'ctrl-t') { this.cmdDetails(); return; }

    // While the LLM runs, typing edits the prompt freely; only Enter queues
    // the line for submission, and Esc / Ctrl+C interrupt the LLM.
    if (this.running && (ev.key === 'escape' || ev.key === 'ctrl-c')) {
      this.abort?.abort();
      return;
    }
    if (this.running && ev.key === 'enter') {
      const text = this.editor.submit();
      if (text.trim()) {
        this.queuedInputs.push(text.trim());
        this.renderer.appendText(paint('dim', `  queued: ${text.trim()}`, this.palette));
      }
      this.refreshPrompt();
      return;
    }

    const now = Date.now();
    if (ev.key !== 'ctrl-c') this._lastCtrlC = 0;

    switch (ev.key) {
      case 'enter':
        this.onSubmit(this.editor.submit());
        break;
      case 'newline':
        this.editor.newline();
        this.refreshPrompt();
        break;
      case 'tab':
        // Tab completes: opens the menu if needed, inserts the candidate when
        // there is only one, otherwise cycles the highlight so alternatives
        // can be browsed before narrowing down.
        if (!this.editor.completion) {
          this.editor.requestCompletion();
        } else if (this.editor.completion.items.length === 1) {
          this.editor.acceptCompletion();
        } else {
          this.editor.completeNext();
        }
        this.refreshPrompt();
        break;
      case 'shift-tab':
        if (this.editor.completion) this.editor.completePrev();
        else this.cycleMode();
        this.refreshPrompt();
        break;
      case 'up': this.editor.historyUp(); this.refreshPrompt(); break;
      case 'down': this.editor.historyDown(); this.refreshPrompt(); break;
      case 'left': this.editor.moveLeft(); this.refreshPrompt(); break;
      case 'right': this.editor.moveRight(); this.refreshPrompt(); break;
      case 'home': this.editor.home(); this.refreshPrompt(); break;
      case 'end': this.editor.end(); this.refreshPrompt(); break;
      case 'word-left': this.editor.moveWordLeft(); this.refreshPrompt(); break;
      case 'word-right': this.editor.moveWordRight(); this.refreshPrompt(); break;
      case 'backspace': this.editor.backspace(); this.refreshPrompt(); break;
      case 'delete': this.editor.delete(); this.refreshPrompt(); break;
      case 'ctrl-u': this.editor.killToStart(); this.refreshPrompt(); break;
      case 'ctrl-k': this.editor.killLine(); this.refreshPrompt(); break;
      case 'ctrl-g': this.renderer.jumpToBottom(); break;
      case 'ctrl-y': this.copyLastAnswer(); break;
      case 'ctrl-t': this.cmdDetails(); break;
      case 'ctrl-p': this.toggleMouse(); break;
      case 'ctrl-l': this.renderer.repaintAll(); break;
      case 'ctrl-c':
        // Double-ctrl-c to quit when the line is empty (aider pattern):
        // first press clears/arms, second within 2s exits. A lone press
        // on a non-empty line just clears the draft.
        if (this.editor.value) {
          this._lastCtrlC = 0;
          this.editor.reset();
          this.refreshPrompt();
        } else if (this._lastCtrlC && (now - this._lastCtrlC) < 2000) {
          this.stop();
        } else {
          this._lastCtrlC = now;
          this.renderer.appendText(paint('dim', '  (ctrl-c again to quit)', this.palette));
        }
        break;
      case 'ctrl-d':
        if (!this.editor.value) this.stop();
        break;
      case 'ctrl-z':
        // Suspend: leave alt screen, send SIGTSTP.
        this.term.exit();
        process.kill(process.pid, 'SIGTSTP');
        break;
      case 'char':
        this.editor.insert(ev.char);
        this.editor.requestCompletion();
        this.refreshPrompt();
        break;
      case 'chars':
        this.editor.insert(ev.text);
        this.editor.requestCompletion();
        this.refreshPrompt();
        break;
      default:
        break;
    }
  }

  handleScroll(key) {
    // Renderer convention: positive delta scrolls up (back into history).
    switch (key) {
      case 'pageup': this.renderer.scrollPage(1); return true;
      case 'pagedown': this.renderer.scrollPage(-1); return true;
      case 'shift-up': this.renderer.scrollBy(1); return true;
      case 'shift-down': this.renderer.scrollBy(-1); return true;
      case 'wheel-up': this.renderer.scrollBy(3); return true;
      case 'wheel-down': this.renderer.scrollBy(-3); return true;
      default: return false;
    }
  }

  refreshPrompt() {
    // During an authorization the prompt shows nothing editable: entry is
    // disabled until y/n, then the pending draft comes back.
    if (this.awaitingApproval) {
      this.renderer.setPrompt('', 0, { placeholder: this.placeholder() });
      this.renderer.setCompletion(null);
      return;
    }
    this.renderer.setPrompt(this.editor.value, this.editor.cursor, { placeholder: this.placeholder() });
    this.renderer.setCompletion(this.editor.completion);
  }

  complete(value, cursor = value.length) {
    const slash = this.slashComplete(value);
    if (slash.length) return slash;
    return this.bashComplete(value, cursor);
  }

  async onSubmit(text, { goal = false, check } = {}) {
    let trimmed = text.trim();
    if (!trimmed) { this.refreshPrompt(); return; }

    // Vim muscle memory: ":q" is the same keystroke as "/quit" here. Colon
    // commands are rewritten to slash commands before dispatch, so the registry
    // (aliases, confirmations, help) stays the single source of truth. A colon
    // line that is not a command (":echo 1:2", ":hello") is ordinary input and
    // reaches the model untouched.
    const asSlash = !goal && trimmed.startsWith(':') ? exToSlash(trimmed, this.commandNames) : null;
    if (asSlash) {
      // ":wq"/":x" promise a write in vim, so export the transcript first. The
      // session file runCommand saves is for /resume; this is the human-facing one.
      if (exWrites(trimmed)) this.cmdSave();
      await this.runCommand(asSlash);
      this.refreshPrompt();
      return;
    }

    if (!goal && trimmed.startsWith('/')) {
      await this.runCommand(trimmed);
      this.refreshPrompt();
      return;
    }

    // A finished job may have started a turn in the meantime.
    if (this.running) { this.queuedInputs.push(trimmed); return; }

    const again = /^(continue|go on|go ahead|resume|carry on)\W*$/i.test(trimmed);
    const resumed = again && !this.run && this.pausedRun;
    let todoFile = goal || resumed ? null : todoFileIn(trimmed, this.cwd);
    if (todoFile) {
      const ready = await this.convertTodo(todoFile);
      if (ready === 'stopped') {
        this.renderer.appendText(paint('warn', '  your message was not sent either: send it again to go on', this.palette));
        return;
      }
      if (ready === 'as-is') todoFile = null; // an ordinary request, without a run
    }

    this.renderer.append([`${paint('accent', '❯', this.palette, { bold: true })} ${trimmed}`]);
    this.transcriptLog.push({ role: 'user', text: trimmed });
    this.undo?.begin(trimmed);
    // The first one reads the whole folder: start now, the model needs time too.
    if (this.snapshots && !this.snapshots.dir) this.snapshots.capture();
    this.autoWakes = 0;
    this.wakePaused = false;
    if (resumed) {
      await this.resumeRun();
      trimmed = 'Resume the paused run: look at what is done already, then go on with the rest.';
    } else if (goal) await this.startRun({ kind: 'goal', request: trimmed, check });
    else if (todoFile) await this.startRun({ kind: 'todo', file: todoFile, request: trimmed });
    else if (this.run) this.answered(); // this message is the answer
    this.addNote(trimmed);
    if (!again) this.goal = trimmed;
    else if (!this.run && !this.hinted) {
      this.hinted = true;
      this.renderer.appendText(paint('dim', '  (/goal <what should be true at the end> keeps going by itself until it is)', this.palette));
    }
    this.refreshPrompt();
    await this.agentLoop();
  }

  async runCommand(input) {
    const parts = input.slice(1).split(/\s+/);
    const name = parts[0].toLowerCase();
    const args = parts.slice(1).join(' ');
    const cmd = this.commands.find((c) => c.name === name);
    if (!cmd) {
      this.renderer.appendText(paint('err', `unknown command: /${name} — try /help`, this.palette));
      return;
    }
    this.commandBusy = true; // /compact rewrites the messages: no wake-up now
    try {
      await cmd.run(args);
    } finally {
      this.commandBusy = false;
    }
    this.updateStatus();
    this.saveSession();
    this.wakeIfIdle();
  }

  /** The conversation changed: jobs of the old one no longer wake the agent. */
  leaveJobsBehind() {
    this.jobEpoch = (this.jobEpoch || 0) + 1;
    this.notices = [];
    this.goal = '';
    this.endRun('paused', 'the conversation changed');
    this.pausedRun = null;
  }

  cmdClear() {
    this.leaveJobsBehind();
    this.messages = [];
    this.transcriptLog = [];
    this.resetContextCounters(); // an empty transcript is not a 128k prompt
    this.undo = new Undo();
    this.todoSeen = false;
    this.loadNotes();
    this.renderer.clearTranscript();
  }

  async cmdSessions() {
    const p = this.palette;
    this.sessionCandidates = await discoverSessions(this.cwd, SESSIONS_DIR);
    if (!this.sessionCandidates.length) {
      this.renderer.appendText(paint('dim', `  no previous agent sessions for ${this.cwd}`, p));
      return;
    }
    const counts = {};
    for (const c of this.sessionCandidates) counts[c.source] = (counts[c.source] || 0) + 1;
    const summary = Object.entries(counts).map(([k, n]) => `${k}:${n}`).join('  ');
    const lines = [
      paint('fg', `previous sessions in ${this.cwd}:`, p, { bold: true }),
      paint('dim', `  ${summary} (${this.sessionCandidates.length} total)`, p),
    ];
    for (const c of this.sessionCandidates.slice(0, 25)) {
      const when = (c.updated || '?').slice(0, 16).replace('T', ' ');
      lines.push(`  ${paint('accent', c.source.padEnd(9), p)} ${paint('dim', when, p)}  ${paint('fg', String(c.title).slice(0, 70), p)}`);
    }
    lines.push(paint('dim', '  resume with: /resume [source|id]  or launch: lacli -c', p));
    this.renderer.append(lines);
  }

  async cmdResume(args) {
    await this.loadSessionFromArg(args);
  }

  async loadSessionFromArg(filter) {
    const p = this.palette;
    if (!this.sessionCandidates.length) {
      this.sessionCandidates = await discoverSessions(this.cwd, SESSIONS_DIR);
    }
    const f = (filter || '').trim().toLowerCase();
    const pool = f
      ? this.sessionCandidates.filter((c) => c.source === f || String(c.id).toLowerCase().includes(f))
      : this.sessionCandidates;
    for (const c of pool) {
      try {
        const data = await c.load();
        if (data.messages?.length) {
          this.applySession(c, data);
          return;
        }
      } catch { /* try next */ }
    }
    this.renderer.appendText(paint('err', `  no resumable session${f ? ` matching "${f}"` : ''} for ${this.cwd}`, p));
  }

  sessionFile() {
    return join(SESSIONS_DIR, `${this.sessionId}.json`);
  }

  saveSession() {
    // Opened and closed without a word: nothing to come back to.
    if (!this.messages.length && !this.transcriptLog.length && !existsSync(this.sessionFile())) return;
    try {
      mkdirSync(SESSIONS_DIR, { recursive: true });
      writeFileSync(this.sessionFile(), JSON.stringify({
        id: this.sessionId,
        cwd: this.cwd,
        messages: this.messages,
        transcript: this.transcriptLog,
        usage: this.usage,
        run: this.savedRun(),
        updated: new Date().toISOString(),
      }), 'utf8');
    } catch { /* best effort */ }
  }

  /** What a later session needs to take the run up again. */
  savedRun() {
    const run = this.converting ? null : this.run || this.pausedRun;
    return run ? { kind: run.kind, file: run.file, request: run.request, check: run.check } : undefined;
  }

  /** Apply a session loaded from any supported agent/cache. */
  applySession(candidate, data) {
    this.leaveJobsBehind();
    this.messages = data.messages || [];
    this.transcriptLog = data.transcript?.length
      ? data.transcript
      : this.messages
        .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .map((m) => ({ role: m.role, text: m.content }));
    this.usage = data.usage || { prompt: 0, completion: 0 };
    if (candidate.source === 'lacli' && data.id) this.sessionId = data.id;

    // Replay the visible tail of the transcript (capped so startup stays fast).
    let shown = 0;
    for (const e of this.transcriptLog.slice(-60)) {
      if (shown > 32_000) break;
      if (e.role === 'user') {
        shown += (e.text || '').length;
        this.renderer.append([`${paint('accent', '❯', this.palette, { bold: true })} ${e.text}`]);
      } else if (e.role === 'assistant') {
        shown += (e.text || '').length;
        this.renderer.append(renderMarkdown(e.text, this.palette));
      } else if (e.role === 'tool') {
        const text = e.text || '';
        const nl = text.indexOf('\n');
        if (nl === -1) {
          this.renderer.appendText(paint('dim', `  ⚙ ${text}`, this.palette));
        } else {
          shown += Math.min(text.length - nl, 600);
          this.renderer.appendTool(
            paint('dim', `  ⚙ ${text.slice(0, nl)}`, this.palette),
            toolOutputLines(text.slice(nl + 1), this.palette),
          );
        }
      }
    }
    const p = this.palette;
    const ago = candidate.updated ? candidate.updated.slice(0, 16).replace('T', ' ') : '?';
    this.renderer.appendText(paint('dim',
      `— resumed ${candidate.source} · ${String(candidate.id).slice(0, 12)} · ${ago} · ${this.messages.length} msgs —`, p));
    // A run never starts again by itself: somebody has to be there to say so.
    if (data.run?.request) {
      this.pausedRun = data.run;
      this.renderer.appendText(paint('accent2', `  a run is paused: ${data.run.request.split('\n')[0].slice(0, 120)} — type "continue" to resume it`, p));
    }
    this.updateStatus();
  }

  /** Find previous Vibe/Claude/OpenCode/Goose/Aider/LaCLI sessions for cwd
   *  and continue from the freshest one when --continue/-c/--resume/-r is set
   *  (or when config.autoResume is enabled). */
  async loadSession() {
    const opt = this.opts.resume || this.opts.continue;
    const auto = this.opts.noResume ? false : Boolean(this.cfg.file?.autoResume);
    if (!opt && !auto) return;
    const filter = typeof opt === 'string' ? opt.toLowerCase() : null;

    try {
      this.sessionCandidates = await discoverSessions(this.cwd, SESSIONS_DIR);
      const pool = filter
        ? this.sessionCandidates.filter((c) => c.source === filter
          || String(c.id).toLowerCase().includes(filter))
        : this.sessionCandidates;
      for (const c of pool) {
        try {
          const data = await c.load();
          if (data.messages?.length) {
            this.applySession(c, data);
            return;
          }
        } catch { /* try next */ }
      }
      if (filter) {
        this.renderer.appendText(paint('dim', `  no resumable session matching "${filter}" in ${this.cwd}`, this.palette));
      } else {
        this.renderer.appendText(paint('dim', `  no previous agent sessions found for ${this.cwd}`, this.palette));
      }
    } catch (err) {
      this.renderer.appendText(paint('dim', `  resume scan failed: ${err.message}`, this.palette));
    }
  }

  quit() {
    this.saveSession();
    this.stop();
  }
}
