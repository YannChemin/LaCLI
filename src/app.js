// ---------------------------------------------------------------------------
// LaCLI application: wires terminal, renderer, theme watcher, agent loop,
// commands, and session persistence.
// ---------------------------------------------------------------------------

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';

import { Terminal, LineEditor } from './terminal.js';
import { Renderer, renderMarkdown, visibleWidth } from './renderer.js';
import {
  detectTheme, watchGnomeTheme, paletteFromGnome, paint, RESET, BOLD, DIM, ITALIC, fg, bg,
} from './theme.js';
import { Config, CONFIG_PATH, PERMISSIONS_PATH, anthropicKeySource } from './config.js';
import { chatStream, LLMError, TRUNCATED } from './llm.js';
import { JobManager, formatDuration, lastLines, metaMonitorSlots, writeSlot } from './jobs.js';
import {
  TODO_FORMAT, TODO_TEMPLATE, CONVERT_REQUEST, TASK_STATUS_DEF, runInstructions, todoFileIn, mentionsTodo,
  findTodo, parseTodo, readTodo, progress, nextItem, checkTodo, lostLines, markItem,
} from './todo.js';
import { TOOL_DEFS, runTool, setMcpManager } from './tools.js';
import { buildCommands, slashCompleter, bashCompleter, exToSlash, exWrites } from './commands.js';
import { copyToClipboard } from './clipboard.js';
import { McpManager } from './mcp.js';
import { discoverSessions } from './resume.js';
import {
  Policy, Grants, grantsStore, MODES, modeNamed, folderSavePath, describeWriteFolders,
  parseWriteFolders, folderCoversPath, normalizeWriteFolder,
} from './policy.js';
import {
  estimateTokens, contextWindowFor, contextLimitFromError, isContextOverflow,
  shouldCompact, formatTokens,
} from './context.js';

const SYSTEM_PROMPT = `You are LaCLI, a concise terminal coding agent.
You help with coding tasks: reading, writing, editing files, running commands, searching code.
Work directly and efficiently. Prefer small, verifiable steps.
When a task is done, say so briefly. Never pad answers.
Use tools when they help; do not narrate every tool call at length.
Run anything slow with bash background:true. When such a job ends you get an automatic message with its result: pick the task up again from there. Until then do other useful work, or end your turn saying what you are waiting for. Never invent a result.
Format responses in markdown suitable for a terminal (short lines, code fences).`;

const SESSIONS_DIR = join(homedir(), '.local', 'share', 'lacli', 'sessions');
const JOBS_DIR = join(homedir(), '.local', 'share', 'lacli', 'jobs');
const BACKUP_DIR = join(homedir(), '.local', 'share', 'lacli', 'todo-backups');

// Consecutive replies LaCLI will ask the model to finish or repeat by itself.
const MAX_NUDGES = 2;
// Replies in a row without any real work before a TODO run gives up.
const MAX_IDLE_REPLIES = 3;
// How often a TODO.md conversion may be sent back for correction.
const MAX_CONVERT_FIXES = 3;

// What a refusal says back to the model. Goose's DECLINED_RESPONSE exists
// because a bare "denied" makes a model retry with a variation forever; opencode
// does the same with a CorrectedError ("the user declined this tool call").
const DECLINED_RESPONSE = 'The user declined this tool call. Do not retry it or reword it to get around the decline. '
  + 'If there is no alternative way to continue, say what you needed and stop.';
const DENIED_PREFIX = 'This action is not available in the current approval mode, so it was not attempted. '
  + 'Do not retry it or reword it to get around the restriction.';

// What /compact (and automatic compaction) asks for. Short on purpose: the
// summary is the part that has to fit every time after this.
const SUMMARY_INSTRUCTION = 'Summarize the conversation so far in under 200 words, preserving decisions, file paths, and code context. Output only the summary.';

function toolOutputLines(text, palette) {
  const shown = text.length > 600 ? text.slice(0, 600) + '\n…' : text;
  return shown.split('\n').map((l) => paint('dim', `  │ ${l}`, palette));
}

/** A plain-text digest of the turns being summarized. Real messages would have
 *  to keep every tool call paired with its result to survive validation, and a
 *  summariser does not need that, it needs the words. A fat tool dump must also
 *  not overflow the very window compaction exists to protect, so each turn is
 *  clipped and the oldest turns go first. */
export function shrinkForSummary(messages, budget) {
  const lines = messages.map((m) => {
    let text = typeof m?.content === 'string' ? m.content : '';
    const calls = (m?.tool_calls || [])
      .map((tc) => `${tc?.function?.name}(${tc?.function?.arguments || ''})`);
    if (calls.length) text = `${text}${text ? '\n' : ''}[calls: ${calls.join(', ')}]`;
    if (m?.role === 'tool') text = text ? `[result] ${text}` : '[result]';
    if (text.length > 1200) text = `${text.slice(0, 1200)}…`;
    return `${m?.role || 'note'}: ${text}`;
  });
  // The newest turns are the ones a summary must not fudge, so keep those and
  // drop the oldest until the request fits the budget.
  while (lines.length > 1 && estimateTokens([{ role: 'user', content: lines.join('\n') }]) > budget) {
    lines.shift();
  }
  return lines;
}

export class App {
  constructor(opts = {}) {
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
    this.renderer = new Renderer(this.term, { palette: this.palette, details: this.details });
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
    this.todo = null;          // the TODO run, see src/todo.js
    this.converting = null;    // set while a TODO.md is brought into the format
    this.usage = { prompt: 0, completion: 0 };
    // Context window bookkeeping (src/context.js). `reported` is what the
    // server counted for the prompt it just saw; `reportedAt` is how long the
    // transcript was then, so everything appended since is added on top of a
    // real number instead of a guess. `known` remembers what a server said
    // about a model, because the table is only a guess until it does.
    this.ctxKnown = Object.create(null);
    this.ctx = { model: '', window: 0, source: 'table', used: 0, reported: 0, reportedAt: 0, overhead: 0 };
    this.refreshWindow();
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

  /** What the model is told about the current posture, so it does not keep
   *  reaching for tools the policy has taken away (opencode rewrites the
   *  denied-edit message in plan mode; aider's ask/help prompts say
   *  "do not propose changes"). */
  modeNote() {
    const mode = this.policy.mode.name;
    if (mode === 'plan') {
      return 'Plan mode: reading and inspection are available, but tools that change anything are removed. Describe the changes you would make instead of attempting them.';
    }
    if (mode === 'yolo') {
      return 'Auto-accept is fully on: tool calls run without confirmation. Be precise with destructive commands.';
    }
    if (mode === 'auto') {
      return 'Most actions run without confirmation; a mutating shell command may still be declined by the user. Prefer the narrowest command that works.';
    }
    if (mode === 'ask') {
      return 'Every tool call is confirmed by the user one at a time. Batch related reads into as few calls as you can.';
    }
    return null;
  }

  // --- context window ----------------------------------------------------------

  /** The window to measure against, in tokens: `"contextWindow"` in the config
   *  says so, then a number a server taught us about this exact model, then the
   *  table for the model id. Re-read on every turn, so `/model` cannot leave a
   *  measurement from another model in place. */
  refreshWindow() {
    const id = this.cfg.modelId || '';
    if (id === this.ctx.model) return;
    this.ctx.model = id;
    this.ctx.reported = 0; // a different model counted a different prompt
    this.ctx.reportedAt = 0;
    this.ctx.overhead = 0;
    const forced = this.cfg.contextWindowOverride;
    const learned = this.ctxKnown[id] || 0;
    this.ctx.window = forced || learned || contextWindowFor(id);
    this.ctx.source = forced ? 'config' : learned ? 'server' : 'table';
  }

  /** Remember a limit a server stated for the current model. Returns true when
   *  the number is new, which is when it is worth saying so out loud. */
  learnWindow(tokens, why = 'server') {
    const n = Number(tokens) || 0;
    if (n < 512) return false;
    const id = this.cfg.modelId || '';
    const isNew = this.ctxKnown[id] !== n;
    this.ctxKnown[id] = n;
    if (isNew && !this.cfg.contextWindowOverride) {
      this.ctx.window = n;
      this.ctx.source = why;
    }
    return isNew;
  }

  /** Roughly what the next request would carry: what the server last counted
   *  for a prompt of this shape, plus everything appended to the transcript
   *  since it counted. A server that reports nothing leaves only the estimate,
   *  which is why the trigger sits at half the window and not near the top. */
  contextUsed() {
    this.refreshWindow();
    const est = estimateTokens(this.messages) + this.ctx.overhead;
    if (!this.ctx.reported) return est;
    const cut = Math.min(Math.max(this.ctx.reportedAt, 0), this.messages.length);
    return Math.max(est, this.ctx.reported + estimateTokens(this.messages.slice(cut)));
  }

  /** Fraction of the window in use. */
  contextFill() {
    this.refreshWindow();
    return this.ctx.window > 0 ? this.contextUsed() / this.ctx.window : 0;
  }

  resetContextCounters() {
    this.ctx.reported = 0;
    this.ctx.reportedAt = 0;
    this.ctx.overhead = 0;
  }

  /** Is it time to summarise? Half the window by default: the point is to
   *  compact while there is still room for a long answer *after* the summary,
   *  and to stay clear of the limit even when the estimate is off by a third. */
  autoCompactDue() {
    if (!this.cfg.autoCompact) return false;
    return shouldCompact({
      used: this.contextUsed(),
      window: this.ctx.window,
      at: this.cfg.compactAt,
      messages: this.messages.length,
    });
  }

  // --- lifecycle -------------------------------------------------------------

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

    // Offer the folder we were launched in. aider and opencode both assume
    // the checkout you started them in is yours to edit; LaCLI asks once,
    // because a yes here is worth more than a dozen `a` answers later.
    await this.offerWorkingFolder();

    // One format for every TODO.md, so nothing else has to cope with others.
    const todoFile = findTodo(this.cwd);
    if (todoFile) await this.convertTodo(todoFile);

    if (this.opts.initialPrompt) {
      this.onSubmit(this.opts.initialPrompt);
    }
  }

  /** Ask (once per session) whether writes under the launch folder should stop
   *  prompting. Skipped when the config's `"writes"` already cover it, when
   *  there is nothing to say, or when nobody is at the keyboard. */
  async offerWorkingFolder() {
    this.writePrompted = true;
    if (!this.policy.interactive) return;
    if (this.policy.mode.name === 'yolo' || this.policy.mode.name === 'auto') return;
    if (folderCoversPath(this.configWriteFolders, this.cwd)) return;
    if (folderCoversPath(this.grants.writeFolders, this.cwd)) return;
    const yes = await this.askYesNo(
      `open ${this.cwd} for writing? edits there stop prompting  ${paint('dim', '[Y/n]', this.palette)}`,
      true,
    );
    if (!yes) {
      this.renderer.appendText(paint('dim', '  (edits here will still ask; /writes changes that later)', this.palette));
      return;
    }
    this.addWriteFolder(this.cwd);
  }

  /** One question, one answer: `y`/`n` now, Enter for the default. */
  askYesNo(question, defaultYes = true) {
    this.awaitingApproval = true;
    this.refreshPrompt();
    return new Promise((resolve) => {
      this.renderer.append([question]);
      const prev = this.term._listener;
      const done = (answer) => {
        this.awaitingApproval = false;
        this.term._listener = prev;
        this.refreshPrompt();
        resolve(answer);
      };
      this.term._listener = (ev) => {
        if (ev.key === 'ctrl-a') { this.acceptAll(); return done(true); }
        const ch = ev.key === 'char' ? ev.char : null;
        if (ch === 'y' || ch === 'Y') return done(true);
        if (ch === 'n' || ch === 'N') return done(false);
        if (ev.key === 'enter') return done(defaultYes);
        if (ev.key === 'escape' || ev.key === 'ctrl-c') return done(false);
      };
    });
  }

  /** Remember a folder as open for writing and say where it landed. */
  addWriteFolder(dir) {
    const before = this.grants.writeFolders.length;
    this.grants.addWriteFolder(dir, this.cwd);
    if (this.grants.writeFolders.length === before) {
      this.renderer.appendText(paint('dim', `  ${dir} is already open for writing`, this.palette));
      return false;
    }
    this.grants.flushWrites();
    this.renderer.appendText(paint('dim', `  open for writing: ${dir} (remembered in ${PERMISSIONS_PATH})`, this.palette));
    this.updateStatus();
    return true;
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
    if (this.awaitingApproval) return 'waiting for approval — y a n s or ctrl+a';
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
    // The default posture is quiet; anything else must be visible, and `yolo`
    // loudest (opencode keeps autoaccept in the UI, goose shows the mode).
    const mode = this.policy.mode.name;
    let approve = '';
    if (mode !== 'guarded') approve = ` · ${mode}`;
    if (mode === 'yolo') approve = ' · yolo';
    if (this.policy.skippedTurn) approve += ' · skipping';
    if (this.todo) {
      const { done, total } = progress(readTodo(this.todo.file));
      approve += ` · TODO${total ? ` ${done}/${total}` : ''}${this.todo.waiting ? ' waiting for you' : ''}`;
    }
    const nJobs = this.jobs?.running().length || 0;
    if (nJobs) approve += ` · ${nJobs} job${nJobs > 1 ? 's' : ''} running`;
    const details = this.details ? ' · details' : '';
    const mouse = this.mouse ? '' : ' · select';
    this.renderer.setStatus(
      `${this.cfg.provider} · ${model} · ${this.themeMode}${tokenStr}${ctxStr}${approve}${details}${mouse}`,
    );
  }

  // --- input handling ----------------------------------------------------------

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

  // --- submission ---------------------------------------------------------------

  async onSubmit(text) {
    const trimmed = text.trim();
    if (!trimmed) { this.refreshPrompt(); return; }

    // Vim muscle memory: ":q" is the same keystroke as "/quit" here. Colon
    // commands are rewritten to slash commands before dispatch, so the registry
    // (aliases, confirmations, help) stays the single source of truth. A colon
    // line that is not a command (":echo 1:2", ":hello") is ordinary input and
    // reaches the model untouched.
    const asSlash = trimmed.startsWith(':') ? exToSlash(trimmed, this.commandNames) : null;
    if (asSlash) {
      // ":wq"/":x" promise a write in vim, so export the transcript first. The
      // session file runCommand saves is for /resume; this is the human-facing one.
      if (exWrites(trimmed)) this.cmdSave();
      await this.runCommand(asSlash);
      this.refreshPrompt();
      return;
    }

    if (trimmed.startsWith('/')) {
      await this.runCommand(trimmed);
      this.refreshPrompt();
      return;
    }

    // A finished job may have started a turn in the meantime.
    if (this.running) { this.queuedInputs.push(trimmed); return; }

    let todoFile = todoFileIn(trimmed, this.cwd);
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
    this.messages.push({ role: 'user', content: trimmed });
    this.goal = trimmed;
    this.autoWakes = 0;
    this.wakePaused = false;
    if (todoFile) this.startTodo(todoFile, trimmed);
    if (this.todo) this.todo.waiting = false; // this message is the answer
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

  // --- TODO runs -------------------------------------------------------------------

  startTodo(file, request) {
    const fresh = !this.todo;
    this.todo = { file, request, waiting: false, idle: 0 };
    if (fresh) {
      this.renderer.appendText(paint('accent2',
        `  ▶ TODO run on ${file}: no step limit, stops when it is finished or needs a decision (Esc stops it)`, this.palette));
    }
    this.todoSlot('running', request);
    this.updateStatus();
  }

  /** Have the model bring a TODO.md into the format. The work happens in a
   *  conversation of its own, so a long file does not fill the user's.
   *  Returns 'ready' when the file follows the format, 'stopped' when the user
   *  pressed Esc, and 'as-is' when it stays in its own format: the policy
   *  forbids changing it, or the conversion failed. A text that failed once is
   *  only tried again with `force` (/todo convert) or after an edit. */
  async convertTodo(file, { force = false } = {}) {
    const say = (role, s) => this.renderer.appendText(paint(role, `  ${s}`, this.palette));
    const original = readFileSync(file, 'utf8');
    const problems = checkTodo(original);
    if (!problems.length) return 'ready';
    const asIs = 'LaCLI works with it as an ordinary file, without a TODO run';
    if (!this.policy.interactive || this.policy.decide('edit', { path: file }).effect === 'deny') {
      say('dim', `${file} is not in the LaCLI format, and the approval policy forbids changing it: ${asIs}`);
      return 'as-is';
    }
    const dir = this.backupDir || BACKUP_DIR;
    const failedList = join(dir, 'failed');
    const hash = createHash('sha256').update(original).digest('hex');
    if (!force && existsSync(failedList) && readFileSync(failedList, 'utf8').includes(hash)) {
      say('dim', `${file} could not be converted before: ${asIs} (/todo convert tries again)`);
      return 'as-is';
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = join(dir, `${stamp}-${basename(dirname(file))}-TODO.md`);
    writeFileSync(backup, original, { encoding: 'utf8', mode: 0o600 });
    say('accent2', `${file} is not in the LaCLI format (${problems.length} differences): converting it (Esc stops this)`);
    say('dim', `original kept in ${backup}`);

    const mine = { messages: this.messages, goal: this.goal, todo: this.todo };
    const convert = { original, tries: 0, accepted: false, ended: '' };
    this.converting = convert;
    this.todo = { file, request: CONVERT_REQUEST, waiting: false, idle: 0 };
    this.messages = [{ role: 'user', content: `[Automatic message from LaCLI, not typed by the user] ${file}: ${CONVERT_REQUEST}\n\nDifferences found:\n${problems.slice(0, 40).join('\n')}` }];
    this.resetContextCounters();
    this.todoSlot('running', 'converting to the LaCLI format');
    try {
      await this.agentLoop();
    } finally {
      this.endTodo('failed', 'conversion stopped');
      this.converting = null;
      Object.assign(this, mine);
      this.wakePaused = false;
      this.resetContextCounters();
      this.updateStatus();
      this.saveSession();
    }
    if (convert.accepted) return 'ready';
    writeFileSync(file, original, 'utf8');
    if (convert.ended === 'stopped') {
      say('warn', `conversion stopped: ${file} is back to its original text`);
      return 'stopped';
    }
    // A lost connection says nothing about the file, so it is not remembered.
    if (convert.ended !== 'error') appendFileSync(failedList, `${hash}\n`);
    say('warn', `the conversion failed: ${file} is back to its original text. ${asIs} (/todo convert tries again)`);
    return 'as-is';
  }

  /** The model says the conversion is finished: believe the file instead. */
  checkConversion() {
    const c = this.converting;
    let text = '';
    try { text = readFileSync(this.todo.file, 'utf8'); } catch { /* moved away: reported as lost below */ }
    const problems = text.trim() ? checkTodo(text) : ['the file is empty or gone'];
    const lost = lostLines(c.original, text);
    const { length: all } = c.original.split('\n').filter((l) => l.trim());
    if ((problems.length || lost.length) && c.tries < MAX_CONVERT_FIXES) {
      c.tries += 1;
      return [`Not finished yet. Correct this and call finished again.\n${[
        problems.length && `Differences from the format:\n${problems.slice(0, 40).join('\n')}`,
        lost.length && `${lost.length} lines of the original seem to be missing, for example:\n${lost.slice(0, 20).join('\n')}`,
      ].filter(Boolean).join('\n')}`, null];
    }
    c.accepted = !problems.length && lost.length <= all / 20;
    if (c.accepted) {
      const { total } = progress(parseTodo(text));
      this.renderer.appendText(paint('accent2', `  ✔ TODO.md converted: ${total} items`, this.palette));
      if (lost.length) {
        this.renderer.appendText(paint('warn', `  ${lost.length} original lines may be missing, compare with the kept original: ${lost[0].trim().slice(0, 80)}`, this.palette));
      }
    }
    this.endTodo(c.accepted ? 'done' : 'failed', 'conversion');
    return ['The conversion is closed.', 'done'];
  }

  endTodo(state, detail) {
    if (!this.todo) return;
    this.todoSlot(state, detail);
    this.todo = null;
    this.updateStatus();
  }

  /** MetaMonitor: items done out of all items, https://github.com/YannChemin/MetaMonitor */
  todoSlot(state, detail) {
    const { done, total } = progress(readTodo(this.todo.file));
    const slot = {
      name: `LaCLI TODO: ${this.cwd.split('/').pop()}`, detail: String(detail || '').slice(0, 120), state, pid: process.pid,
    };
    if (total) slot.percent = Math.round((100 * done) / total);
    writeSlot(this.jobs?.slotDir, `lacli-${process.pid}-todo`, slot);
  }

  /** The model's signal. Returns [text for the model, turn result or null]. */
  taskStatus({ status, item, summary = '', question = '', options = [] }) {
    if (this.converting) {
      return status === 'finished' ? this.checkConversion()
        : ['Noted. Only finished is needed during a conversion; decide yourself, and keep the wording of the file where in doubt.', null];
    }
    const p = this.palette;
    const { file } = this.todo;
    const id = /T\d+/i.exec(item || '')?.[0].toUpperCase();
    const mark = (state, fields) => {
      if (!id) return '';
      if (this.policy.decide('edit', { path: file }).effect === 'deny') return ` ${file} was not changed: the approval policy forbids it.`;
      try {
        return markItem(file, id, state, fields) ? ` ${id} is updated in the file.`
          : ` Error: the file has no item ${id}.`;
      } catch (err) { return ` The file could not be updated: ${err.message}.`; }
    };
    const label = [id, summary].filter(Boolean).join(': ');
    switch (status) {
      case 'started': {
        const note = mark('active');
        this.todoSlot('running', id);
        return [`Noted.${note}`, null];
      }
      case 'step_done': {
        if (!id) return ['Error: step_done requires the item number.', null];
        const note = mark('done', { Result: summary });
        const items = readTodo(file);
        const { done, total } = progress(items);
        this.renderer.appendText(paint('accent2', `  ✔ ${label} (${done}/${total})`, p));
        this.todoSlot('running', label);
        const next = nextItem(items);
        const rest = next ? `Next item in the file:\n${next.text}\nGo on with it if the request covers it; otherwise call task_status with finished.`
          : items.some((i) => ['open', 'decision'].includes(i.state))
            ? 'The remaining items wait for a decision or for another item. If the request is covered, call finished; otherwise needs_decision.'
            : 'No open item is left. If the request is covered, call finished; otherwise go on.';
        return [`Noted.${note} ${rest}`, null];
      }
      case 'needs_decision': {
        if (!question.trim()) return ['Error: needs_decision requires a question the user can answer.', null];
        const list = Array.isArray(options) ? options.map(String) : [String(options)];
        const lettered = list.map((o, i) => (/^[A-Z][).]/.test(o) ? o : `${String.fromCharCode(65 + i)}) ${o}`));
        const note = mark('decision', { Question: question, Options: lettered.join(' ') });
        this.todo.waiting = true;
        this.renderer.appendText(paint('warn', `  ◆ decision needed${id ? ` for ${id}` : ''}: ${question}`, p));
        for (const o of lettered) this.renderer.appendText(paint('fg', `      ${o}`, p));
        this.renderer.appendText(paint('dim', '  type your answer and the run goes on', p));
        this.transcriptLog.push({ role: 'assistant', text: `Decision needed: ${question}\n${lettered.join('\n')}` });
        this.todoSlot('blocked', question);
        return [`The user has been asked.${note} Their answer is the next message${id ? `: record it as "- Decision: ..." under ${id}, call task_status with started, and go on` : ''}.`, 'decision'];
      }
      case 'waiting_for_job':
        if (!this.liveNotices().length && !this.jobs?.running().some((j) => j.epoch === this.jobEpoch)) {
          return ['Error: no background job is running. Go on with the work.', null];
        }
        return ['You will be told when the job ends.', 'done'];
      case 'finished':
        this.renderer.appendText(paint('accent2', `  ■ TODO run finished${label ? ` — ${label}` : ''}`, p));
        this.endTodo('done', label);
        return ['The run is closed.', 'done'];
      default:
        return ['Error: status must be started, step_done, needs_decision, waiting_for_job or finished.', null];
    }
  }

  /** A reply ended without a signal: send the model back to work, unless it
   *  has stopped working altogether. */
  keepTodoGoing() {
    if (this.todo.idle >= MAX_IDLE_REPLIES) {
      this.renderer.appendText(paint('warn',
        `  ■ TODO run stopped: ${MAX_IDLE_REPLIES} replies in a row without any work${this.converting ? '' : ' — /todo resumes it'}`, this.palette));
      this.endTodo('failed', 'no work in the last replies');
      return 'done';
    }
    this.addNote('[Automatic message from LaCLI, not typed by the user] The TODO run is still active. Go on with the work. '
      + 'If the request is covered, call task_status with finished; if only the user can make the next choice, call it with needs_decision.');
    return 'continue';
  }

  /** The run may last for hours, so what the user types joins the next step
   *  instead of waiting for the end. */
  deliverQueued() {
    if (this.converting) return true; // not a conversation with the user
    if (this.queuedInputs.some((t) => /^[/:]todo\s+stop$/i.test(t))) {
      this.queuedInputs = this.queuedInputs.filter((t) => !/^[/:]todo\s+stop$/i.test(t));
      this.cmdTodo('stop');
      return false;
    }
    for (const text of this.queuedInputs.filter((t) => !/^[/:]/.test(t))) {
      this.renderer.append([`${paint('accent', '❯', this.palette, { bold: true })} ${text}`]);
      this.transcriptLog.push({ role: 'user', text });
      this.addNote(`[Message typed by the user during the run]\n${text}`);
    }
    this.queuedInputs = this.queuedInputs.filter((t) => /^[/:]/.test(t));
    return true;
  }

  cmdTodo(args) {
    const p = this.palette;
    const text = (args || '').trim();
    const say = (role, s) => this.renderer.appendText(paint(role, `  ${s}`, p));
    const word = text.toLowerCase();
    if (word === 'stop') {
      say('dim', this.todo ? 'TODO run stopped — /todo resumes it' : 'no TODO run is active');
      this.endTodo('paused', 'stopped by the user');
      return;
    }
    const file = findTodo(this.cwd);
    if (word === 'new') {
      if (file) { say('err', `${file} already exists — /todo convert changes it to the format`); return; }
      const path = join(this.cwd, 'TODO.md');
      writeFileSync(path, TODO_TEMPLATE, { encoding: 'utf8', flag: 'wx' });
      say('accent2', `created ${path}`);
      this.renderer.append(TODO_FORMAT.split('\n').map((l) => paint('dim', `  ${l}`, p)));
      return;
    }
    if (!file) { say('err', `no TODO.md in ${this.cwd} — /todo new creates one`); return; }
    if (word === 'check') {
      const text = readFileSync(file, 'utf8');
      const items = parseTodo(text);
      const problems = checkTodo(text);
      const { done, total } = progress(items);
      say('fg', `${file}: ${done}/${total} done, ${problems.length ? `${problems.length} differences from the format` : 'follows the format'}`);
      for (const x of problems.slice(0, 20)) say('dim', `  ${x}`);
      if (problems.length > 20) say('dim', `  … and ${problems.length - 20} more`);
      if (problems.length) say('dim', '/todo convert has the model correct it');
      return;
    }
    if (word === 'convert') {
      setImmediate(async () => {
        if (await this.convertTodo(file, { force: true }) === 'ready') say('dim', `${file} follows the format`);
      });
      return;
    }
    const request = text || 'Work through the open items, in order.';
    setImmediate(() => { this.onSubmit(`${basename(file)}: ${request}`); });
  }

  // --- background jobs -----------------------------------------------------------

  onJobEnd(job) {
    const ok = job.code === 0 && !job.stopped && !job.error;
    this.renderer.appendText(paint(ok ? 'accent2' : 'warn',
      `  ● job ${job.id} ${this.jobs.describe(job)} · ${job.command.split('\n')[0].slice(0, 80)}`, this.palette));
    this.updateStatus();
    if (job.epoch !== this.jobEpoch) return; // started before /clear or /resume
    // The user stopping a job is no reason to start talking.
    this.notices.push({ job, wake: job.stopped !== 'user' });
    this.wakeIfIdle();
  }

  /** Off unless "jobCheckins" is set (/jobs checkin on). */
  onJobQuiet(job) {
    if (!this.cfg.jobCheckins || job.epoch !== this.jobEpoch) return;
    this.renderer.appendText(paint('dim',
      `  ● job ${job.id} has printed nothing for ${formatDuration(Date.now() - job.lastOutput)} — asking the agent to check`, this.palette));
    this.notices.push({ job, wake: true, quiet: true });
    this.wakeIfIdle();
  }

  /** News the model has not seen: a job it already read about is not news. */
  liveNotices() {
    return (this.notices || []).filter((n) => (n.quiet ? !n.job.ended : !n.job.reported));
  }

  /** Start a turn because a job has news, unless something else is going on:
   *  then the news goes out with the next request anyway. */
  wakeIfIdle() {
    if (this.running || this.commandBusy || this.awaitingApproval || this.converting) return;
    const news = this.liveNotices().filter((n) => n.wake);
    if (!news.length) return;
    const deciding = this.todo?.waiting;
    if (deciding || this.wakePaused || (!this.todo && this.autoWakes >= this.cfg.jobWakeLimit)) {
      if (news.every((n) => n.held)) return; // already said so
      for (const n of news) n.held = true;
      const why = deciding ? 'your decision comes first' : this.wakePaused ? 'you interrupted the agent'
        : `${this.autoWakes} automatic turns since your last message`;
      this.renderer.appendText(paint('dim', `  (not resuming by itself: ${why}. The result goes with your next message)`, this.palette));
      return;
    }
    this.autoWakes += 1;
    this.agentLoop();
  }

  /** Hand the waiting news to the model, just before a request. */
  deliverNotices() {
    if (this.converting) return; // news belongs in the user's conversation
    const live = this.liveNotices();
    this.notices = [];
    for (const { job, quiet } of live) {
      const text = [
        '[Automatic message from LaCLI, not typed by the user]',
        quiet
          ? `Job ${job.id} is still running but has printed nothing for ${formatDuration(Date.now() - job.lastOutput)}. Check whether it is stuck; if it is fine, just say so and end your turn.`
          : `Job ${job.id} ${this.jobs.describe(job)}.`,
        `Command: ${job.command}`,
        job.goal ? `It was started while working on this request: ${job.goal.slice(0, 500)}` : null,
        `Log: ${job.log}`,
        `--- last output ---\n${lastLines(job.log, 40) || '(none)'}\n--- end of output ---`,
        quiet ? null : 'Use this result to continue the task.',
      ].filter(Boolean).join('\n');
      if (!quiet) job.reported = true;
      this.addNote(text);
      this.transcriptLog.push({ role: 'job', text });
    }
  }

  /** Add text for the model where every chat template accepts it: several
   *  servers refuse two user messages in a row, or a user message right after
   *  a tool result, so there it joins the last message. */
  addNote(text) {
    const last = this.messages[this.messages.length - 1];
    if ((last?.role === 'user' || last?.role === 'tool') && typeof last.content === 'string') {
      last.content += `\n\n${text}`;
    } else {
      this.messages.push({ role: 'user', content: text });
    }
  }

  async cmdJobs(args) {
    const p = this.palette;
    const [sub, value] = (args || '').trim().toLowerCase().split(/\s+/);
    if (sub === 'kill') {
      const job = this.jobs.get(value);
      if (!job || job.ended) {
        this.renderer.appendText(paint('err', `  no running job ${value || ''} — /jobs shows the list`, p));
        return;
      }
      await this.jobs.kill(job, 'user');
      return;
    }
    if (sub === 'checkin') {
      if (value !== 'on' && value !== 'off') {
        this.renderer.appendText(paint('err', '  usage: /jobs checkin on|off', p));
        return;
      }
      this.cfg.setJobCheckins(value === 'on');
    } else if (sub) {
      this.renderer.appendText(paint('err', '  usage: /jobs [kill <n> | checkin on|off]', p));
      return;
    }
    const lines = [paint('fg', 'background jobs', p, { bold: true })];
    for (const j of this.jobs.list()) {
      lines.push(`  ${paint(j.ended ? 'dim' : 'accent', String(j.id).padStart(2), p)} ${paint('dim', `${this.jobs.describe(j)} · ${j.command.split('\n')[0].slice(0, 80)}`, p)}`);
      lines.push(paint('dim', `     ${j.log}`, p));
    }
    if (!this.jobs.list().length) lines.push(paint('dim', '  none', p));
    lines.push(paint('dim', this.cfg.jobCheckins
      ? `  check-in on: the agent looks at a job silent for ${this.cfg.jobCheckinMinutes} min (/jobs checkin off)`
      : '  check-in off: /jobs checkin on has the agent look at jobs that go silent', p));
    this.renderer.append(lines);
  }

  // --- agent loop ----------------------------------------------------------------

  async agentLoop() {
    this.running = true;
    this.abort = new AbortController();
    this.policy.resetTurn(); // a fresh message starts with nothing skipped
    this.renderer.setBusy(true, 'thinking');

    this.nudges = 0;
    this.retries = 0;

    // Asked again at every step: a TODO run has no limit, and may end midway.
    const maxSteps = () => (this.todo ? Infinity : this.cfg.maxSteps || 50);
    if (this.todo) this.todo.idle = 0;
    try {
      let result = 'continue';
      for (let i = 0; i < maxSteps() && result === 'continue'; i++) {
        if (this.todo && !this.deliverQueued()) { result = 'done'; break; }
        this.deliverNotices();
        result = await this.turn();
        // A job ended while the model was writing its goodbye.
        if (result === 'done' && !this.converting && this.liveNotices().some((n) => n.wake)) result = 'continue';
      }
      if (result === 'interrupted') {
        this.wakePaused = true;
        if (this.converting) this.converting.ended = 'stopped';
        else if (this.todo) this.cmdTodo('stop');
      }
      if (result === 'continue') {
        this.renderer.endStream();
        this.renderer.appendText(paint('warn',
          `  ■ paused after ${maxSteps()} steps, the task may not be finished — type "continue" to go on ("maxSteps" in the config sets the limit)`, this.palette));
      }
    } catch (err) {
      this.handleError(err);
      if (this.converting) this.converting.ended = 'error';
      else if (this.todo) {
        this.todoSlot('blocked', err.message);
        this.renderer.appendText(paint('dim', '  the TODO run is still open — type "continue" to go on', this.palette));
      }
    } finally {
      this.running = false;
      this.abort = null;
      this.renderer.setBusy(false);
      this.renderer.endStream();
      this.repairToolCalls();
      this.updateStatus();
      this.saveSession();
      this.refreshPrompt();
      // Lines queued with Enter while the LLM ran go out next, in order.
      if (this.queuedInputs.length) {
        const next = this.queuedInputs.shift();
        setImmediate(() => { this.onSubmit(next); });
      } else {
        setImmediate(() => { this.wakeIfIdle(); });
      }
    }
  }

  /** Goose-style interrupt repair: an interrupted turn can leave an
   *  assistant tool_call with no tool results, which breaks the next
   *  request. Synthesize error results so the conversation stays valid. */
  repairToolCalls() {
    // Some results may already be in: look past them for the call.
    const last = this.messages.findLast((m) => m.role !== 'tool');
    if (last?.role !== 'assistant' || !last.tool_calls?.length) return;
    const answered = new Set(
      this.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id),
    );
    for (const tc of last.tool_calls) {
      if (!answered.has(tc.id)) {
        this.messages.push({
          role: 'tool', tool_call_id: tc.id,
          content: 'Interrupted by the user.',
        });
      }
    }
  }

  async turn(attempt = 0) {
    // Never send a prompt we already know is half the window: compact first,
    // while the model still has something to summarize from.
    if (attempt === 0 && this.autoCompactDue()) await this.compact({ auto: true });
    const note = [
      this.modeNote(),
      this.todo && runInstructions(this.todo),
      (this.todo || mentionsTodo(this.goal)) && TODO_FORMAT,
    ].filter(Boolean).join('\n\n');
    const apiMessages = [
      { role: 'system', content: note ? `${SYSTEM_PROMPT}\n\n${note}` : SYSTEM_PROMPT },
      ...this.messages,
    ];
    // A denied tool is not offered at all, so the model cannot try to use it
    // (opencode isActionDenied drives tool discovery the same way).
    const tools = this.policy.visibleTools(TOOL_DEFS);
    if (this.todo) tools.push(TASK_STATUS_DEF);
    // The server counts the system prompt and the tool schemas too, and neither
    // is in this.messages: carry their size as a constant on top of its number.
    this.ctx.overhead = estimateTokens([apiMessages[0]])
      + Math.ceil(JSON.stringify(tools || []).length / 4);
    const sentCount = this.messages.length;

    let textBuf = '';
    let toolCalls = [];
    let streamed = false;
    let stop = null;

    try {
      for await (const ev of chatStream(this.cfg, {
        messages: apiMessages,
        tools,
        signal: this.abort.signal,
      })) {
        if (ev.type === 'text') {
          if (!streamed) { this.renderer.beginStream(); streamed = true; }
          textBuf += ev.text;
          this.renderer.streamChunk(ev.text);
        } else if (ev.type === 'tool_calls') {
          toolCalls.push(...ev.tool_calls);
        } else if (ev.type === 'tool_call') {
          toolCalls.push(ev.tool_call);
        } else if (ev.type === 'stop') {
          stop = ev.reason;
        } else if (ev.type === 'usage') {
          this.usage.prompt += ev.usage.prompt_tokens || 0;
          this.usage.completion += ev.usage.completion_tokens || 0;
          if (ev.usage.prompt_tokens) {
            // The true size of a true prompt. Everything appended after this
            // request is the only part the estimate has to carry.
            this.ctx.reported = ev.usage.prompt_tokens;
            this.ctx.reportedAt = sentCount;
          }
        }
      }
    } catch (err) {
      if (err.name === 'AbortError') {
        this.renderer.endStream(); // commit partial text before the note
        this.renderer.appendText(paint('dim', '— interrupted —', this.palette, { italic: true }));
        return 'interrupted';
      }
      if (err.retryable && this.retries < MAX_NUDGES) {
        this.retries += 1;
        this.renderer.endStream();
        this.renderer.appendText(paint('warn', `  ↻ ${err.message} — trying again (${this.retries}/${MAX_NUDGES})`, this.palette));
        return this.turn(attempt);
      }
      // The other failure an over-long transcript causes: the server said no to
      // the size of it. Believe the number in its message, shrink, send once.
      if (err instanceof LLMError && this.cfg.autoCompact && isContextOverflow(err.message)) {
        this.renderer.endStream();
        this.learnWindow(
          contextLimitFromError(err.message)
          || Math.floor((this.ctx.reported || this.ctx.window) * 0.8),
          'server',
        );
        const shrank = attempt === 0 && await this.compact({ auto: true });
        if (shrank) {
          this.renderer.appendText(paint('dim', `  ↻ prompt did not fit ${
            formatTokens(this.ctx.window)} tokens — compacted and retrying`, this.palette));
          return this.turn(1);
        }
        this.renderer.appendText(paint('dim', `  (window taken as ${
          formatTokens(this.ctx.window)} — /compact when you can)`, this.palette));
      }
      throw err;
    }

    this.renderer.endStream();
    streamed = false;

    this.retries = 0;

    // A reply cut off by the output limit, or an empty one, is not the end of
    // the task: ask for the rest instead of stopping without a word.
    const truncated = TRUNCATED.has(stop);
    const isJson = (s) => { try { JSON.parse(s || '{}'); return true; } catch { return false; } };
    const cutCall = truncated && toolCalls.some((tc) => !isJson(tc.function.arguments));
    if (cutCall) toolCalls = []; // half a command must never run
    if (!toolCalls.length && (truncated || !textBuf.trim())) {
      if (textBuf.trim() || cutCall) {
        this.messages.push({ role: 'assistant', content: textBuf || '(tool call cut off)' });
      }
      if (textBuf.trim()) this.transcriptLog.push({ role: 'assistant', text: textBuf });
      const what = truncated ? 'the reply was cut off by the output limit' : 'the model sent an empty reply';
      if (this.nudges >= MAX_NUDGES) {
        this.renderer.appendText(paint('warn', `  ■ stopped: ${what} ${MAX_NUDGES + 1} times in a row`, this.palette));
        this.endTodo('failed', what);
        return 'done';
      }
      this.nudges += 1;
      this.renderer.appendText(paint('dim', `  ↻ ${what} — asking for the rest`, this.palette));
      this.addNote(`[Automatic message from LaCLI, not typed by the user] ${
        cutCall ? 'Your tool call was cut off by the output limit and was not run. Send it again in smaller parts.'
          : truncated ? 'Your reply was cut off by the output limit. Continue exactly where it stopped.'
            : 'Your last reply was empty. Continue the task, or say briefly that it is finished.'}`);
      return 'continue';
    }
    this.nudges = 0;

    const assistantMsg = { role: 'assistant', content: textBuf || null };
    if (toolCalls.length) assistantMsg.tool_calls = toolCalls;
    this.messages.push(assistantMsg);
    if (textBuf) this.transcriptLog.push({ role: 'assistant', text: textBuf });

    if (!toolCalls.length) {
      if (!this.todo) return 'done';
      this.todo.idle += 1;
      return this.keepTodoGoing();
    }

    // A step with real work in it shows the TODO run is alive.
    const working = toolCalls.some((tc) => tc.function.name !== 'task_status');
    if (this.todo) this.todo.idle = working ? 0 : this.todo.idle + 1;
    let signal = null;

    // Execute tools.
    for (const tc of toolCalls) {
      const name = tc.function.name;
      let args;
      try { args = JSON.parse(tc.function.arguments || '{}'); } catch { args = {}; }
      const summary = this.toolSummary(name, args);

      // A signal to LaCLI, not an action: nothing to approve.
      if (name === 'task_status') {
        const [text, result] = this.todo ? this.taskStatus(args || {}) : ['No TODO run is active.', null];
        this.messages.push({ role: 'tool', tool_call_id: tc.id, content: text });
        signal = result || signal;
        continue;
      }

      const decision = this.policy.decide(name, args);

      // Refuse a tool the policy has taken away without ever asking (opencode
      // hides it, so reaching it means the model tried something unavailable).
      if (decision.effect === 'deny') {
        this.messages.push({
          role: 'tool', tool_call_id: tc.id,
          content: `${DENIED_PREFIX}${decision.reason ? ` (${decision.reason})` : ''}`,
        });
        this.transcriptLog.push({ role: 'tool', text: `denied: ${summary} — ${decision.reason || 'denied'}` });
        this.renderer.appendText(paint('dim', `  ⊘ ${summary} — denied (${decision.reason || 'policy'})`, this.palette));
        continue;
      }

      let approved = decision.effect === 'allow';
      if (!approved) approved = await this.confirmTool(name, summary, args, decision);
      if (!approved) {
        // Say so: a modal that vanishes with no trace reads as a hung agent.
        this.renderer.appendText(paint('dim', `  ⊘ ${summary} — ${
          this.policy.skippedTurn ? 'skipped for this turn' : 'declined'}`, this.palette));
        this.messages.push({ role: 'tool', tool_call_id: tc.id, content: DECLINED_RESPONSE });
        this.transcriptLog.push({ role: 'tool', text: `denied: ${summary}` });
        continue;
      }

      // Same call three times in a row with nobody watching: stop treating it
      // as routine and ask (goose RepetitionInspector, opencode V1 doom_loop).
      // Only silently-allowed calls are counted: an ask the human answered is
      // already a human in the loop, and yolo asks nothing at all.
      const quiet = approved && decision.effect === 'allow' && this.policy.watchesRepeats();
      if (quiet && this.policy.noteRepeat(decision.key)) {
        const again = await this.confirmTool(name, summary, args, {
          ...decision, required: true, save: [], reason: 'repeated identical call',
        });
        if (!again) {
          this.renderer.appendText(paint('dim', `  ⊘ ${summary} — declined`, this.palette));
          this.messages.push({ role: 'tool', tool_call_id: tc.id, content: DECLINED_RESPONSE });
          this.transcriptLog.push({ role: 'tool', text: `denied: ${summary}` });
          continue;
        }
      }

      const waived = this.policy.lastWaived;
      const output = await runTool(name, tc.function.arguments, {
        cwd: this.cwd, jobs: this.jobs, signal: this.abort?.signal, goal: this.goal, epoch: this.jobEpoch,
        writeFolders: this.policy.folders(),
      });
      this.updateStatus();
      const shown = output.length > 600 ? output.slice(0, 600) + '\n…' : output;
      const lines = toolOutputLines(output, this.palette);
      if (waived) {
        lines.unshift(paint('warn', `  │ ⚠ yolo ran this despite: ${waived}`, this.palette));
        this.policy.lastWaived = null;
      }
      this.renderer.appendTool(
        paint('dim', `  ⚙ ${summary}`, this.palette),
        lines,
      );
      this.transcriptLog.push({ role: 'tool', text: `${summary}\n${shown}` });
      this.messages.push({ role: 'tool', tool_call_id: tc.id, content: output });
      // Esc during a tool stops here; repairToolCalls answers the other calls.
      if (this.abort?.signal.aborted) {
        this.renderer.appendText(paint('dim', '— interrupted —', this.palette, { italic: true }));
        return 'interrupted';
      }
    }
    if (!signal && this.todo?.idle >= MAX_IDLE_REPLIES) return this.keepTodoGoing();
    return signal || 'continue';
  }

  toolSummary(name, args) {
    switch (name) {
      case 'read': return `read ${args.path}`;
      case 'write': return `write ${args.path} (${(args.content || '').length} chars)`;
      case 'edit': return `edit ${args.path}`;
      case 'bash': return `bash${args.background ? ' (background)' : ''}: ${args.command}`;
      case 'glob': return `glob ${args.pattern}`;
      case 'grep': return `grep /${args.pattern}/`;
      case 'job_output': return `job output ${args.job ?? ''}`.trim();
      case 'job_wait': return `job wait ${args.job}`;
      case 'job_kill': return `job kill ${args.job}`;
      case 'mcp_servers': return 'mcp servers';
      case 'mcp_tools': return `mcp tools ${args.server || ''}`.trim();
      case 'mcp_call': return `mcp ${args.server || ''}.${args.tool || ''}`;
      default: return name;
    }
  }

  /** Modal confirmation. Keys: y once · a always (only when there is something
   *  safe to remember) · n no · s skip the rest of this turn. Enter takes the
   *  mode's default answer, which is yes in `ask` (aider defaults every prompt
   *  to yes) and no elsewhere. */
  async confirmTool(name, summary, args = {}, decision = null) {
    const p = this.palette;
    const mode = this.policy.mode;
    const d = decision || this.policy.decide(name, args);
    const canAlways = d.save.length > 0;
    const defaultYes = Boolean(mode.defaultYes) && !d.required;

    // Aider's explicit_yes_required shows as a warning the blanket mode cannot
    // wave through; goose hides "always" behind a security alert.
    const NOTES = {
      'repeated identical call': 'the same call three times in a row',
      'no rule matched': `${mode.label} mode asks before this`,
    };
    const why = d.required && d.reason && !NOTES[d.reason] ? d.reason : null;
    // An unexpected prompt says why it is unexpected.
    const note = why ? null : (NOTES[d.reason] || d.reason);

    let keys = defaultYes ? 'Y/n' : 'y/N';
    if (canAlways && d.folder) keys = defaultYes ? 'Y/a/f/n/s' : 'y/a/f/n/s';
    else if (canAlways) keys = defaultYes ? 'Y/a/n/s' : 'y/a/n/s';
    else if (d.folder) keys = defaultYes ? 'Y/f/n/s' : 'y/f/n/s';
    const line = [
      `${paint(d.required ? 'err' : 'warn', '  ? ', p, { bold: true })} allow ${paint('fg', summary, p)}? ${paint('dim', `[${keys}]`, p)}`,
    ];
    if (why) line.unshift(paint('err', `  ⚠ ${why}${d.required && !canAlways ? ' — nothing remembered' : ''}`, p));
    if (note) line.push(paint('dim', `  ${note}`, p));
    if (canAlways) line.push(paint('dim', `  a → always: ${d.save.join(', ')}`, p));
    if (d.folder) {
      line.push(paint('dim',
        d.saveFolder === null ? `  f → always: writes anywhere in ${d.folder}` : `  f → always: writes in ${d.folder} (config.json)`,
        p));
    }
    if (!canAlways && !d.folder && !note && d.opaque) {
      line.push(paint('dim', '  (nothing remembered: this command cannot be summarised as a pattern)', p));
    }

    line.push(paint('dim', '  ctrl+a → accept this and everything after it', p));

    this.awaitingApproval = true;
    this.refreshPrompt();
    this.renderer.setBusy(true, 'asking');
    return new Promise((resolveConfirm) => {
      this.renderer.append(line);
      const prev = this.term._listener;
      const done = (yes) => {
        if (!this.awaitingApproval) return;
        this.awaitingApproval = false;
        this.term._listener = prev;
        this.renderer.setBusy(true, 'thinking');
        this.refreshPrompt();
        resolveConfirm(yes);
      };
      this.term._listener = (ev) => {
        // Yes to this call and to every one after it.
        if (ev.key === 'ctrl-a') { this.acceptAll(); return done(true); }
        const ch = ev.key === 'char' ? ev.char : null;
        if (ch === 'y' || ch === 'Y') return done(true);
        if (ch === 'a' || ch === 'A') {
          if (canAlways) {
            const added = this.policy.remember(d);
            this.renderer.appendText(paint('dim',
              `  remembered: ${added.map((e) => `${e.action} ${e.resource}`).join(', ')}${added.length ? '' : ' (already known)'}`, p));
          }
          return done(true);
        }
        if (ch === 'f' || ch === 'F') {
          // The folder answer: yes to this call, plus every write in the
          // folder it sits in. Where it lands depends on what the config
          // already opens (folderSavePath): the machine's grants file, or the
          // config itself — never both.
          if (d.folder) {
            if (d.saveFolder === null) {
              this.configWriteFolders.push(d.folder);
              this.renderer.appendText(paint('dim',
                `  remembered: writes in ${d.folder} (config "writes")`, p));
            } else {
              this.addWriteFolder(d.folder);
            }
            return done(true);
          }
          if (canAlways) {
            const added = this.policy.remember(d);
            this.renderer.appendText(paint('dim',
              `  remembered: ${added.map((e) => `${e.action} ${e.resource}`).join(', ')}${added.length ? '' : ' (already known)'}`, p));
            return done(true);
          }
        }
        if (ch === 's' || ch === 'S') {
          this.policy.skippedTurn = true; // aider ConfirmGroup: "(S)kip all"
          this.updateStatus();
          return done(false);
        }
        if (ch === 'n' || ch === 'N') return done(false);
        if (ev.key === 'enter') return done(defaultYes); // blank line = default
        if (ev.key === 'escape' || ev.key === 'ctrl-c') return done(false);
      };
    });
  }

  handleError(err) {
    const p = this.palette;
    if (err instanceof LLMError) {
      let msg = err.message;
      if (err.status === 401) msg += ' — check your API key (/provider, env, or config)';
      if (err.status === 429) msg += ' — rate limited, try again shortly';
      if (isContextOverflow(err.message)) {
        // Auto-compact is off or already tried: say what the size really is.
        this.learnWindow(contextLimitFromError(err.message) || 0);
        msg += `\n  the prompt is over the model's context window (/compact, or /compact on to do it automatically)`;
      }
      this.renderer.appendText(paint('err', `  ✗ ${msg}`, p));
    } else {
      this.renderer.appendText(paint('err', `  ✗ ${err.message}`, p));
    }
    this.transcriptLog.push({ role: 'error', text: err.message });
  }

  // --- commands --------------------------------------------------------------------

  cmdHelp() {
    const p = this.palette;
    const lines = [paint('accent', 'LaCLI', p, { bold: true }), paint('dim', 'unlicensed license · zen terminal agent', p), ''];
    lines.push(paint('fg', 'commands', p, { bold: true }));
    for (const c of this.commands.filter((x) => !x.hidden)) {
      lines.push(`  ${paint('accent', `/${c.name}`.padEnd(12), p)} ${paint('dim', c.description, p)}`);
    }
    lines.push('');
    lines.push(paint('fg', 'keys', p, { bold: true }));
    const keys = [
      ['enter', 'send'], ['alt+enter / ctrl+j', 'newline in prompt'],
      ['tab / shift-tab', 'complete'], ['↑ ↓', 'history'],
      ['pgup / pgdn · wheel', 'scroll transcript'], ['ctrl+g', 'jump to bottom'],
      ['ctrl+y', 'copy last answer'], ['ctrl+p', 'toggle mouse (text select)'],
      ['ctrl+t', 'roll up / expand tool details'],
      ['ctrl+a', 'accept everything this session / back'],
      ['enter (while running)', 'queue the line for the next turn'],
      ['ctrl+u / ctrl+k', 'cut line'], ['ctrl+l', 'redraw'], ['esc', 'interrupt run'],
      ['ctrl+c (×2) / ctrl+d', 'quit (empty line)'], ['ctrl+z', 'suspend'],
      [':q / :wq / :x / :h', 'vim-style ex commands (also :mode plan)'],
    ];
    for (const [k, d] of keys) {
      lines.push(`  ${paint('accent2', k.padEnd(22), p)} ${paint('dim', d, p)}`);
    }
    lines.push('');
    lines.push(paint('dim', `config: ${CONFIG_PATH}`, p));
    this.renderer.append(lines);
  }

  async cmdModel(args) {
    const p = this.palette;
    args = (args || '').trim();
    if (!args) {
      // Combined catalog: every provider (built-in + user-defined), with
      // openai-compatible servers without a static list auto-detected live.
      const catalog = await this.cfg.listAllModels();
      const lines = [paint('fg', 'models:', p, { bold: true })];
      const byProvider = new Map();
      for (const m of catalog) {
        if (!byProvider.has(m.provider)) byProvider.set(m.provider, []);
        byProvider.get(m.provider).push(m);
      }
      for (const [pid, models] of byProvider) {
        const def = this.cfg.providers[pid];
        const auto = (!def.models || def.models.length === 0)
          ? paint('dim', ' (auto-detected)', p) : '';
        const cur = pid === this.cfg.provider
          ? paint('accent', '●', p) : paint('dim', ' ', p);
        lines.push(` ${cur} ${paint('accent2', pid, p)}${auto}`);
        for (const m of models) {
          const on = (pid === this.cfg.provider && m.id === this.cfg.modelId)
            ? paint('accent', '●', p) : ' ';
          lines.push(`   ${on} ${m.id}${m.label && m.label !== m.id ? paint('dim', ` — ${m.label}`, p) : ''}`);
        }
      }
      if (!byProvider.size) {
        lines.push(paint('dim', '  (none — check /provider, keys, and local servers)', p));
      }
      lines.push(paint('dim', 'switch with: /model <id>', p));
      this.renderer.append(lines);
      return;
    }

    // Accept "/model <id>" or "/model <provider> <id>" (explicit, no ambiguity).
    const parts = args.split(/\s+/);
    if (parts.length >= 2 && this.cfg.providers[parts[0]]) {
      const pid = parts[0];
      const modelId = parts.slice(1).join(' ');
      const wasProvider = this.cfg.provider;
      if (pid !== wasProvider) this.cfg.setProvider(pid, modelId);
      else this.cfg.setModel(modelId);
      const note = pid !== wasProvider ? paint('dim', ` (provider → ${pid})`, p) : '';
      this.renderer.appendText(paint('accent2', `  model → ${modelId}${note}`, p));
      this.updateStatus();
      return;
    }

    // Resolve the id across providers; prefer current provider.
    const catalog = await this.cfg.listAllModels();
    let matches = catalog.filter((m) => m.id === args);
    if (!matches.length) {
      // Scan static defs directly (robust when catalog missed it).
      for (const [pid, def] of Object.entries(this.cfg.providers)) {
        if ((def.models || []).some((m) => (m.id || m) === args)) matches.push({ id: args, provider: pid });
      }
    }
    const current = matches.find((m) => m.provider === this.cfg.provider);
    const target = current || matches[0];

    // If not in any known list, keep it on the current provider (lets private
    // provider/model ids work even when offline / not listed).
    if (!target) {
      this.cfg.setModel(args);
      this.renderer.appendText(paint('accent2', `  model → ${args}`, p));
      this.updateStatus();
      return;
    }

    const pid = target.provider;
    const wasProvider = this.cfg.provider;
    if (pid !== wasProvider) this.cfg.setProvider(pid, args);
    else this.cfg.setModel(args);
    const note = pid !== wasProvider ? paint('dim', ` (provider → ${pid})`, p) : '';
    this.renderer.appendText(paint('accent2', `  model → ${args}${note}`, p));
    this.updateStatus();
  }

  async cmdProvider(args) {
    const p = this.palette;
    if (!args) {
      const lines = [paint('fg', 'providers:', p, { bold: true })];
      for (const [id, def] of Object.entries(this.cfg.providers)) {
        const cur = id === this.cfg.provider ? paint('accent', '●', p) : ' ';
        let note = '';
        if (id === 'anthropic') {
          const src = anthropicKeySource();
          note = src ? ` (key: ${src})` : ' (no API key — set ANTHROPIC_API_KEY)';
        } else if ((def.apiKeyEnv || []).length > 0 && !(def.apiKeyEnv || []).some((e) => process.env[e])) {
          // May still be resolvable from files/opencode auth; only warn for env-only providers.
          if (id !== 'ollama') note = ' (no env key)';
        }
        lines.push(` ${cur} ${id.padEnd(12)} ${paint('dim', def.name + note, p)}`);
      }
      lines.push(paint('dim', 'switch with: /provider <name>', p));
      this.renderer.append(lines);
      return;
    }
    try {
      this.cfg.setProvider(args);
      this.renderer.appendText(paint('accent2', `  provider → ${args} · model → ${this.cfg.modelId}`, p));
    } catch (err) {
      this.renderer.appendText(paint('err', `  ${err.message}`, p));
    }
    this.updateStatus();
  }

  /** The conversation changed: jobs of the old one no longer wake the agent. */
  leaveJobsBehind() {
    this.jobEpoch = (this.jobEpoch || 0) + 1;
    this.notices = [];
    this.goal = '';
    this.endTodo('paused', 'the conversation changed');
  }

  cmdClear() {
    this.leaveJobsBehind();
    this.messages = [];
    this.transcriptLog = [];
    this.resetContextCounters(); // an empty transcript is not a 128k prompt
    this.renderer.clearTranscript();
  }

  cmdZen() {
    this.cfg.setZen(!this.cfg.zen);
    this.renderer.appendText(paint('dim', this.cfg.zen ? '  zen on' : '  zen off', this.palette));
    this.updateStatus();
    this.refreshPrompt();
  }

  _themeDetails(p) {
    const parts = [];
    if (p.gtkTheme) parts.push(p.gtkTheme);
    if (p.accentName) parts.push(`accent ${p.accentName}`);
    if (p.monospaceFont) parts.push(p.monospaceFont);
    parts.push(`fg ${p.fg}  accent ${p.accent}  bg ${p.bg}`);
    return parts.join(' · ');
  }

  cmdTheme(args) {
    const mode = (args || 'auto').toLowerCase();
    if (mode === 'auto') {
      this.themeOverride = null;
      const detected = detectTheme();
      this.themeMode = detected;
      this.palette = paletteFromGnome(detected);
      this.renderer.setTheme(detected);
      this.renderer.p = this.palette;
      this.renderer.appendText(paint('dim', `  theme → auto (${detected})`, this.palette));
      this.renderer.appendText(paint('dim', `  ${this._themeDetails(this.palette)}`, this.palette));
    } else if (mode === 'dark' || mode === 'light') {
      this.themeOverride = mode;
      this.themeMode = mode;
      this.palette = paletteFromGnome(mode);
      this.renderer.setTheme(mode);
      this.renderer.p = this.palette;
      this.renderer.appendText(paint('dim', `  theme → ${mode} (forced)`, this.palette));
      this.renderer.appendText(paint('dim', `  ${this._themeDetails(this.palette)}`, this.palette));
    } else {
      this.renderer.appendText(paint('err', '  usage: /theme auto|dark|light', this.palette));
    }
    this.updateStatus();
  }

  toggleMouse() {
    this.mouse = !this.mouse;
    this.term.setMouse(this.mouse);
    this.renderer.appendText(
      this.mouse
        ? paint('dim', '  mouse on (wheel scroll; native text selection disabled)', this.palette)
        : paint('dim', '  mouse off (native text selection enabled; use PgUp/PgDn to scroll)', this.palette),
    );
    this.updateStatus();
  }

  cmdMouse(args) {
    const a = (args || '').trim().toLowerCase();
    if (a === 'on') { this.mouse = true; this.term.setMouse(true); this.renderer.appendText(paint('dim', '  mouse on (wheel scroll; native text selection disabled)', this.palette)); this.updateStatus(); return; }
    if (a === 'off') { this.mouse = false; this.term.setMouse(false); this.renderer.appendText(paint('dim', '  mouse off (native text selection enabled; use PgUp/PgDn to scroll)', this.palette)); this.updateStatus(); return; }
    this.toggleMouse();
  }

  /** Roll up or expand tool output details (/details [on|off|last]). */
  cmdDetails(args) {
    const a = (args || '').trim().toLowerCase();
    const p = this.palette;
    if (a === 'last') {
      if (this.renderer.toggleLastTool()) {
        this.renderer.appendText(paint('dim', '  last tool output toggled', p));
      } else {
        this.renderer.appendText(paint('dim', '  no tool output yet', p));
      }
      return;
    }
    const on = a === 'on' ? true : a === 'off' ? false : !this.details;
    this.details = on;
    this.renderer.setDetails(on);
    this.renderer.appendText(paint('dim',
      on ? '  details expanded (/details off or ctrl+t to roll up)' : '  details rolled up (/details or ctrl+t to expand)', p));
    this.updateStatus();
  }

  async cmdMcp(args) {
    const p = this.palette;
    const a = (args || '').trim();
    if (!a || a === 'list') {
      const servers = await this.mcp.listServers();
      const lines = [paint('fg', 'MCP servers:', p, { bold: true })];
      for (const s of servers) {
        const st = !s.enabled ? paint('dim', 'disabled', p)
          : s.connected ? paint('accent', 'connected', p)
          : s.available ? paint('accent2', 'available', p)
          : paint('err', 'unavailable', p);
        lines.push(`  ${paint('accent', s.name.padEnd(12), p)} ${st}  ${paint('dim', s.note || '', p)}`);
        if (s.command) lines.push(`    ${paint('dim', s.command, p)}`);
        if (s.error) lines.push(`    ${paint('err', s.error, p)}`);
      }
      lines.push('');
      lines.push(paint('dim', '  /mcp tools <server>        list tools', p));
      lines.push(paint('dim', '  /mcp call <server> <tool> <json-args?>  call a tool', p));
      lines.push(paint('dim', '  (The agent can also use these automatically via mcp_* tools.)', p));
      this.renderer.append(lines);
      return;
    }
    const parts = a.split(/\s+/);
    const sub = parts[0];
    if (sub === 'tools') {
      const name = parts[1];
      if (!name) { this.renderer.appendText(paint('err', '  usage: /mcp tools <server>', p)); return; }
      this.renderer.appendText(paint('dim', `  listing tools from ${name}…`, p));
      try {
        const tools = await this.mcp.listTools(name);
        const lines = [paint('fg', `${name} tools (${tools.length}):`, p, { bold: true })];
        for (const t of tools) {
          lines.push(`  ${paint('accent', t.name, p)} ${paint('dim', t.description || '', p)}`);
        }
        this.renderer.append(lines);
      } catch (e) {
        this.renderer.appendText(paint('err', `  ${e.message}`, p));
      }
      return;
    }
    if (sub === 'call') {
      const name = parts[1];
      const tool = parts[2];
      if (!name || !tool) { this.renderer.appendText(paint('err', '  usage: /mcp call <server> <tool> <json-args?>', p)); return; }
      const jsonStr = a.slice(a.indexOf(tool) + tool.length).trim();
      let toolArgs = {};
      if (jsonStr) {
        try { toolArgs = JSON.parse(jsonStr); } catch (e) { this.renderer.appendText(paint('err', `  bad JSON args: ${e.message}`, p)); return; }
      }
      this.renderer.appendText(paint('dim', `  calling ${name}.${tool}…`, p));
      try {
        const res = await this.mcp.callTool(name, tool, toolArgs);
        this.renderer.appendText(paint('fg', String(res), p));
      } catch (e) {
        this.renderer.appendText(paint('err', `  ${e.message}`, p));
      }
      return;
    }
    this.renderer.appendText(paint('err', '  usage: /mcp [list|tools <server>|call <server> <tool> <json>]', p));
  }

  copyLastAnswer() {
    // Copy the last assistant message to the system clipboard.
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
        const res = copyToClipboard(m.content);
        if (res.ok) {
          this.renderer.appendText(paint('dim', `  copied last answer to clipboard (${res.via})`, this.palette));
        } else {
          this.renderer.appendText(paint('err', '  could not copy to clipboard (install wl-copy/xclip/xsel)', this.palette));
        }
        return;
      }
    }
    this.renderer.appendText(paint('dim', '  nothing to copy yet', this.palette));
  }

  async cmdCopy() {
    this.copyLastAnswer();
  }

  /** Summarize the older turns into one message, keeping the recent tail.
   *  `auto` is the trigger inside the agent loop: it says why it fired, and on
   *  failure still makes room instead of sending the same refused request. */
  async compact({ auto = false } = {}) {
    const p = this.palette;
    if (this.messages.length < 4) {
      if (!auto) this.renderer.appendText(paint('dim', '  nothing to compact', p));
      return false;
    }
    this.refreshWindow();
    const window = this.ctx.window || 1;
    // Keep the tail the work is actually happening in, but never more than a
    // quarter of the window: when the server has just refused a prompt, the
    // recent tool dumps are part of the problem, not the history. And never all
    // of it — a summary of nothing is not a compaction, which is what a short
    // but enormous transcript (one giant tool dump) would otherwise leave.
    let keep = Math.min(6, this.messages.length - 1);
    while (keep > 1 && (this.tailStart(keep) === 0
      || estimateTokens(this.messages.slice(-keep)) > window * 0.25)) keep -= 1;
    const at = this.tailStart(keep);
    const old = this.messages.slice(0, at);
    const tail = this.messages.slice(at);
    if (!old.length) {
      if (!auto) this.renderer.appendText(paint('dim', '  nothing to compact', p));
      return false;
    }
    this.renderer.appendText(paint('dim', auto
      ? `  ⋯ context at ${Math.round((this.contextUsed() / window) * 100)}% of ${formatTokens(window)} — compacting…`
      : '  compacting…', p));
    const digest = shrinkForSummary(old, Math.max(4096, Math.floor(window * 0.5)));
    const summaryReq = [
      { role: 'system', content: SUMMARY_INSTRUCTION },
      { role: 'user', content: `[Transcript to summarize]\n${digest.join('\n')}` },
    ];
    try {
      let summary = '';
      for await (const ev of chatStream(this.cfg, { messages: summaryReq, signal: this.abort?.signal })) {
        if (ev.type === 'text') summary += ev.text;
      }
      if (!summary.trim()) throw new Error('the model returned an empty summary');
      this.messages = [{ role: 'user', content: `[Conversation summary]\n${summary}` }, ...tail];
      this.resetContextCounters();
      this.renderer.appendText(paint('accent2', `  compacted ${old.length} messages → summary (${
        formatTokens(this.contextUsed())}/${formatTokens(this.ctx.window)} tokens)`, p));
      this.updateStatus();
      return true;
    } catch (err) {
      this.renderer.appendText(paint('err', `  compact failed: ${err.message}`, p));
      if (!auto) return false;
      // A session that cannot summarize still cannot be asked to carry on
      // throwing 400s: drop the old turns and keep going, saying so.
      this.messages = [{
        role: 'user',
        content: `[${old.length} earlier messages were trimmed to fit the model's context window; `
          + 'their content is no longer available.]',
      }, ...tail];
      this.resetContextCounters();
      this.renderer.appendText(paint('dim', `  ⋯ dropped ${old.length} old messages to fit ${
        formatTokens(this.ctx.window)} tokens`, p));
      this.updateStatus();
      return true;
    }
  }

  /** Where a kept tail may begin: never between an assistant's tool call and
   *  the results answering it, which every API rejects as an orphaned result. */
  tailStart(keep) {
    let start = Math.max(0, this.messages.length - keep);
    while (start > 0 && this.messages[start]?.role === 'tool') start -= 1;
    while (start < this.messages.length && this.messages[start]?.role === 'tool') start += 1;
    return start;
  }

  cmdCompactInfo() {
    this.refreshWindow();
    const p = this.palette;
    const used = this.contextUsed();
    const pct = this.ctx.window ? Math.round((used / this.ctx.window) * 100) : 0;
    const from = { config: 'from config.json', server: 'reported by the server', table: 'from the model table' };
    const lines = [paint('fg', `context: ${formatTokens(used)} / ${formatTokens(this.ctx.window)} tokens (${pct}%)`, p, { bold: true })];
    lines.push(paint('dim', `  window ${formatTokens(this.ctx.window)} ${from[this.ctx.source] || this.ctx.source} · ${this.messages.length} messages`, p));
    lines.push(paint('dim', `  compacts at ${Math.round(this.cfg.compactAt * 100)}% · auto-compact ${this.cfg.autoCompact ? 'on' : 'off'} (/compact on|off)`, p));
    if (this.ctx.reported) {
      lines.push(paint('dim', `  last prompt the server counted: ${formatTokens(this.ctx.reported)} tokens`, p));
    }
    this.renderer.append(lines);
    this.updateStatus();
  }

  async cmdCompact(args) {
    const a = (args || '').trim().toLowerCase();
    if (a === 'on' || a === 'off') {
      const on = a === 'on';
      this.cfg.setAutoCompact(on);
      this.renderer.appendText(paint('dim', `  auto-compact ${on ? 'on' : 'off'} — compacts at ${
        Math.round(this.cfg.compactAt * 100)}% of ${formatTokens(this.ctx.window)} tokens`, this.palette));
      this.updateStatus();
      return;
    }
    if (a === 'status' || a === 'info') { this.cmdCompactInfo(); return; }
    await this.compact();
  }

  cmdSave(args) {
    const p = this.palette;
    const file = args || join(homedir(), `lacli-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.md`);
    const md = this.transcriptLog
      .map((e) => `## ${e.role}\n\n${e.text}\n`)
      .join('\n');
    try {
      writeFileSync(file, `# LaCLI session ${this.sessionId}\n\n${md}`, 'utf8');
      this.renderer.appendText(paint('accent2', `  saved → ${file}`, p));
    } catch (err) {
      this.renderer.appendText(paint('err', `  save failed: ${err.message}`, p));
    }
  }

  /** Accept every tool call from now on, risk floor included. Session only:
   *  the config keeps its mode, so one keystroke never disarms later runs. */
  acceptAll() {
    if (this.policy.mode.name === 'yolo') return;
    this.modeBeforeAcceptAll = this.policy.mode.name;
    this.policy.setMode('yolo');
    this.policy.skippedTurn = false;
    this.renderer.appendText(paint('err',
      '  accept everything ON (mode: yolo, this session) — nothing asks again; ctrl+a turns it off', this.palette));
    this.updateStatus();
    this.refreshPrompt();
  }

  /** Ctrl+A outside a question: accept everything, or return to the mode that
   *  was active before. */
  toggleAcceptAll() {
    if (this.policy.mode.name !== 'yolo') { this.acceptAll(); return; }
    this.policy.setMode(this.modeBeforeAcceptAll || 'guarded');
    this.modeBeforeAcceptAll = null;
    this.renderer.appendText(paint('dim',
      `  accept everything off (mode: ${this.policy.mode.name})`, this.palette));
    this.updateStatus();
    this.refreshPrompt();
  }

  /** /approve stays as the fast toggle it always was: guarded <-> auto. */
  cmdApprove() {
    const on = !(this.policy.mode.name === 'auto' || this.policy.mode.name === 'yolo');
    this.cfg.setAutoApprove(on);
    this.policy.setMode(this.cfg.mode);
    const p = this.palette;
    this.renderer.appendText(paint('dim',
      on ? '  auto-approve ON (mode: auto) — /mode plan|ask|guarded|auto|yolo' : '  auto-approve off (mode: guarded)', p));
    this.updateStatus();
    this.refreshPrompt();
  }

  cmdMode(args) {
    const p = this.palette;
    const arg = (args || '').trim();
    if (!arg) {
      this.renderer.append(this.modeLines(p));
      return;
    }
    const mode = modeNamed(arg);
    if (!mode) {
      this.renderer.appendText(paint('err', `  unknown mode: ${arg} — /mode shows the list`, p));
      return;
    }
    this.cfg.setMode(mode.name);
    this.policy.setMode(mode.name);
    this.renderer.appendText(paint('dim', `  mode → ${mode.name} — ${mode.note}`, p));
    if (mode.name === 'yolo') {
      this.renderer.appendText(paint('err', '  yolo: nothing will ask again, including the risk floor', p));
    }
    this.updateStatus();
    this.refreshPrompt();
  }

  modeLines(p) {
    const lines = [paint('fg', 'approval modes', p, { bold: true })];
    for (const m of MODES) {
      const active = m.name === this.policy.mode.name;
      lines.push(`  ${paint(active ? 'accent' : 'accent2', (active ? '▸ ' : '  ') + m.name.padEnd(9), p, { bold: active })} ${paint('dim', m.note, p)}`);
    }
    lines.push('');
    lines.push(paint('dim', '  /mode <name> switches · aliases: approve→ask, smart_approve→guarded, never_ask→auto', p));
    lines.push(paint('dim', `  rules: ${CONFIG_PATH} ("permissions") · remembered grants: ${PERMISSIONS_PATH} (/permissions)`, p));
    return lines;
  }

  /** /permissions [clear] — what the policy will do right now, and why. */
  cmdPermissions(args) {
    const p = this.palette;
    const arg = (args || '').trim().toLowerCase();
    if (arg === 'clear') {
      const n = this.grants.entries.length;
      this.grants.entries = [];
      this.grants.store.save({ permissions: [] });
      this.renderer.appendText(paint('dim', `  dropped ${n} remembered grant${n === 1 ? '' : 's'}`, p));
      return;
    }
    const lines = [paint('fg', `mode: ${this.policy.mode.name}`, p, { bold: true })];
    const authored = this.policy.rules;
    lines.push(paint('dim', `  config rules (${authored.length}) — last match wins, no match asks`, p));
    for (const r of authored) {
      lines.push(`    ${paint(r.effect === 'deny' ? 'err' : r.effect === 'allow' ? 'accent2' : 'warn', r.effect.padEnd(5), p)} ${paint('fg', `${r.action} ${r.resource}`, p)}`);
    }
    if (!authored.length) lines.push(paint('dim', '    (none)', p));
    lines.push(paint('dim', `  remembered grants (${this.grants.entries.length}) — settle an ask only, never a deny`, p));
    for (const g of this.grants.entries) {
      lines.push(`    ${paint('accent2', 'allow'.padEnd(5), p)} ${paint('fg', `${g.action} ${g.resource}`, p)}`);
    }
    if (!this.grants.entries.length) lines.push(paint('dim', '    (none — answer a prompt with `a` to add one)', p));
    if (this.grants.corrupt) {
      lines.push(paint('err', `  ${PERMISSIONS_PATH} is unreadable: left as it is, no grants applied`, p));
    }
    lines.push(paint('dim', '  /permissions clear removes the remembered grants', p));
    this.renderer.append(lines);
  }

  /** /writes [add|remove <folder>] — which folders are open for writing. */
  cmdWrites(args) {
    const p = this.palette;
    const parts = (args || '').trim().split(/\s+/).filter(Boolean);
    const verb = (parts[0] || '').toLowerCase();
    if (verb === 'add' || verb === 'remove') {
      const target = parts.slice(1).join(' ');
      if (!target) {
        this.renderer.appendText(paint('err', `  usage: /writes ${verb} <folder>`, p));
        return;
      }
      const changed = verb === 'add'
        ? this.addWriteFolder(target)
        : this.closeWriteFolder(target);
      if (!changed) this.updateStatus();
      return;
    }
    if (verb) {
      this.renderer.appendText(paint('err', '  usage: /writes  ·  /writes add|remove <folder>', p));
      return;
    }
    const desc = describeWriteFolders(this.grants, this.configWriteFolders);
    const lines = [paint('fg', 'folders open for writing', p, { bold: true })];
    lines.push(paint('dim', `  config (${desc.configured.length}) — the project's own answer, from "writes" in config.json`, p));
    for (const f of desc.configured) lines.push(`    ${paint('accent2', f, p)}`);
    if (!desc.configured.length) lines.push(paint('dim', '    (none)', p));
    lines.push(paint('dim', `  this machine (${desc.granted.length}) — remembered in ${PERMISSIONS_PATH}`, p));
    for (const f of desc.granted) lines.push(`    ${paint('accent2', f, p)}`);
    if (!desc.granted.length) lines.push(paint('dim', '    (none — answer a prompt with `f`, or /writes add <folder>)', p));
    if (this.grants.writesCorrupt) {
      lines.push(paint('err', `  ${PERMISSIONS_PATH} is unreadable: left as it is, no folders applied`, p));
    }
    lines.push(paint('dim', '  /writes add|remove <folder>  ·  edits inside these never ask (a deny or the risk floor still can)', p));
    this.renderer.append(lines);
  }

  /** Close a folder again; a folder the config opened is left to the config. */
  closeWriteFolder(dir) {
    const p = this.palette;
    const target = normalizeWriteFolder(dir, this.cwd);
    if (folderCoversPath(this.configWriteFolders, target) || this.configWriteFolders.includes(target)) {
      this.renderer.appendText(paint('dim',
        `  ${target} comes from "writes" in config.json; edit that to close it`, p));
      return false;
    }
    if (!this.grants.removeWriteFolder(target, this.cwd)) {
      this.renderer.appendText(paint('dim', `  ${target} is not open on this machine`, p));
      return false;
    }
    this.grants.flushWrites();
    this.renderer.appendText(paint('dim', `  closed: ${target}`, p));
    return true;
  }

  cmdCwd() {
    this.renderer.appendText(paint('dim', `  ${this.cwd}`, this.palette));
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

  // --- session persistence -----------------------------------------------------------

  sessionFile() {
    return join(SESSIONS_DIR, `${this.sessionId}.json`);
  }

  saveSession() {
    try {
      mkdirSync(SESSIONS_DIR, { recursive: true });
      writeFileSync(this.sessionFile(), JSON.stringify({
        id: this.sessionId,
        cwd: this.cwd,
        messages: this.messages,
        transcript: this.transcriptLog,
        usage: this.usage,
        updated: new Date().toISOString(),
      }), 'utf8');
    } catch { /* best effort */ }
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

const RESUME_SOURCES = new Set(['lacli', 'vibe', 'claude', 'opencode', 'goose', 'aider']);

/** Parse CLI arguments without launching the TUI (exported for tests). */
export function parseArgs(argv) {
  const opts = {};
  let theme = null;
  const promptParts = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--continue' || a === '-c' || a === '--resume' || a === '-r') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-') && (RESUME_SOURCES.has(next.toLowerCase()) || /^(ses_|[0-9a-f]{8}-)/i.test(next))) {
        opts.resume = next;
        i++;
      } else {
        opts.resume = true;
      }
    } else if (a.startsWith('--continue=') || a.startsWith('--resume=')) {
      opts.resume = a.split('=').slice(1).join('=');
    } else if (a === '--no-resume' || a === '--fresh') {
      opts.noResume = true;
      opts.resume = false;
    } else if (a === '--theme') {
      theme = argv[++i];
    } else if (a.startsWith('--theme=')) {
      theme = a.slice('--theme='.length);
    } else if (a === '--mode') {
      opts.mode = argv[++i];
      if (opts.mode == null) throw new Error('--mode needs one of: plan, ask, guarded, auto, yolo');
    } else if (a.startsWith('--mode=')) {
      opts.mode = a.slice('--mode='.length);
    } else if (a === '--plan') {
      opts.mode = 'plan';
    } else if (a === '--ask') {
      opts.mode = 'ask';
    } else if (a === '--guarded') {
      opts.mode = 'guarded';
    } else if (a === '--auto' || a === '--approve' || a === '--yes' || a === '--yes-always') {
      // aider's --yes-always and opencode's --auto: accept on the user's behalf,
      // but a mutating shell command still needs a human.
      opts.mode = 'auto';
    } else if (a === '--yolo' || a === '--dangerously-skip-permissions') {
      // opencode keeps both as hidden aliases of one boolean; LaCLI splits them
      // because that flag is the only thing standing between auto and no floor.
      opts.mode = 'yolo';
    } else if (a === '--no-autocompact') {
      opts.autoCompact = false;
    } else if (a === '--autocompact') {
      opts.autoCompact = true;
    } else if (a === '--context') {
      const n = Number(argv[++i]);
      if (!(n >= 512)) throw new Error('--context needs a token count, e.g. --context 262144');
      opts.contextWindow = n;
    } else if (a.startsWith('--context=')) {
      const n = Number(a.slice('--context='.length));
      if (!(n >= 512)) throw new Error('--context needs a token count, e.g. --context 262144');
      opts.contextWindow = n;
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else if (!a.startsWith('-')) {
      promptParts.push(a);
    }
  }
  if (promptParts.length) opts.initialPrompt = promptParts.join(' ');
  if (theme) opts.theme = theme;
  // A mistyped mode must fail loudly at the command line: silently running in
  // the default posture is the one thing an approval flag must never do.
  if (opts.mode != null && !modeNamed(opts.mode)) {
    throw new Error(`unknown approval mode: ${opts.mode} (plan, ask, guarded, auto, yolo)`);
  }
  return opts;
}

export async function startApp(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(
      'lacli — zen terminal coding agent\n\n'
      + 'usage: lacli [prompt] [--continue|-c|--resume|-r [source]] [--no-resume] [--theme dark|light]\n'
      + '              [--mode plan|ask|guarded|auto|yolo] [--auto] [--yolo]\n'
      + '              [--context <tokens>] [--no-autocompact]\n\n'
      + '  -c, --continue, -r, --resume   resume latest previous session in this folder\n'
      + '                                 (LaCLI, Vibe, Claude Code, OpenCode, Goose, Aider)\n'
      + '  --resume opencode              pick a specific agent by source\n'
      + '  --no-resume                    ignore config.autoResume\n'
      + '  --mode <name>                  approval mode (also $LACLI_MODE, "mode" in config)\n'
      + '       plan                      read and inspect, never change anything\n'
      + '       ask                       confirm every tool call\n'
      + '       guarded                   default: reads free, in-folder writes free, else ask\n'
      + '       auto                      act freely; mutating shell still asks (also --auto, --yes)\n'
      + '       yolo                      never ask anything (also --yolo,\n'
      + '                                 --dangerously-skip-permissions)\n'
      + '  --context <tokens>             context window to assume (also $LACLI_CONTEXT_WINDOW,\n'
      + '                                 "contextWindow" in config); a limit the server reports\n'
      + '                                 in an error always wins over all three\n'
      + '  --autocompact, --no-autocompact\n'
      + '                                 summarize old turns at half the window (on unless\n'
      + '                                 config "autoCompact" says otherwise)\n',
    );
    return;
  }
  const app = new App(opts);
  await app.start();
}