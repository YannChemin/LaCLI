// ---------------------------------------------------------------------------
// The agent loop: model requests, retries, job news, endings. What happens
// with the tool calls of an answer is in src/toolcalls.js.
// ---------------------------------------------------------------------------

import { spawn } from 'node:child_process';

import { contextLimitFromError, estimateTokens, formatTokens, isContextOverflow } from './context.js';
import { EXPLORE_DEF } from './explore.js';
import { whenDone } from './hooks.js';
import { formatDuration, lastLines } from './jobs.js';
import { chatStream, isTransient, LLMError, TRUNCATED } from './llm.js';
import { MAX_IDLE_REPLIES } from './runs.js';
import { paint } from './theme.js';
import { mentionsTodo, TASK_STATUS_DEF, TODO_FORMAT } from './todo.js';
import { TOOL_DEFS } from './tools.js';

const SYSTEM_PROMPT = `You are LaCLI, a concise terminal coding agent. You read, write and edit files, run commands and search code.

Working:
- Carry a task through to the end: look, change, verify, fix. Do not stop after announcing what you will do, and do not ask whether to continue.
- Read the code before changing it, and keep to its style. Make the change that was asked for and no other.
- Verify with what the project offers (tests, build, linter, running it). Report failures as they are. Never invent a result.
- Decide ordinary details yourself. Ask only when the answer changes the design or the scope and neither the code nor the conversation has it.
- Files may contain changes the user has not committed: never discard them. Do not commit, push or publish unless the user asks for it.
- If a call is declined or refused, do not look for a way around it.

Tools:
- Independent reads and searches go into one reply together. A question that takes many of them goes to explore, if you have it.
- Run anything slow with bash background:true. When such a job ends you get an automatic message with its result: pick the task up again from there. Until then do other useful work, or end your turn saying what you are waiting for.

Answers: short, in markdown for a terminal (short lines, code fences). When a task is done, say what changed and how it was checked.`;

/** Steering the user can give a tool call that was not what they wanted. */
const ASK_USER_DEF = {
  name: 'ask_user',
  description: 'Ask the user one question and wait for the answer. Only for a choice that changes the design, the scope or the result and that neither the code nor the conversation answers. Put your recommendation first.',
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'The question, understandable on its own' },
      options: { type: 'array', items: { type: 'string' }, description: 'Two to five possible answers with their consequences, the recommended one first. The user can always type another.' },
    },
    required: ['question'],
  },
};

const PRESENT_PLAN_DEF = {
  name: 'present_plan',
  description: 'In plan mode: show the finished plan and ask the user to approve it. Clear up open questions with ask_user first, because the plan may then be carried out without anybody watching. Not for answering a question.',
  parameters: {
    type: 'object',
    properties: {
      plan: { type: 'string', description: 'The plan in markdown: the goal, the steps, the files concerned, the decisions made, and how the result will be verified' },
    },
    required: ['plan'],
  },
};

/** Optional parts of a request, in words (OPTIONAL in src/llm.js). */
const REFUSED = {
  history: 'earlier reasoning back', effort: 'an effort setting', thinking: 'a thinking setting',
  cache: 'cache marks', usage: 'usage reports', limit: 'this output limit',
};

// Consecutive replies LaCLI will ask the model to finish or repeat by itself.
const MAX_NUDGES = 2;
const isJson = (text) => { try { JSON.parse(text || '{}'); return true; } catch { return false; } };

export const Agent = (Base) => class extends Base {
  /** What the model is told about the current posture, so it does not keep
   *  reaching for tools the policy has taken away (opencode rewrites the
   *  denied-edit message in plan mode; aider's ask/help prompts say
   *  "do not propose changes"). */
  modeNote() {
    const mode = this.policy.mode.name;
    if (mode === 'plan') {
      return 'Plan mode: you can read and inspect, but the tools that change anything are removed. When the user wants something built or changed, study it, clear up the open choices with ask_user, then call present_plan. Do not attempt the changes.';
    }
    if (mode === 'yolo') return 'Everything runs without confirmation. Be precise with destructive commands.';
    if (mode === 'auto') {
      return 'Work inside the project folder and the temporary folder runs without confirmation. Files elsewhere, git history, other machines, publishing and system changes need the user: leave them out unless the task asks for them.';
    }
    if (mode === 'ask') return 'Every tool call is confirmed by the user one at a time. Batch related reads into as few calls as you can.';
    return null;
  }

  /** The system message and the tools of a request. */
  requestFrame() {
    // Once in, it stays in: every change up here makes the server read the whole
    // conversation anew instead of taking it from its cache.
    this.todoSeen ||= this.run?.kind === 'todo' || mentionsTodo(this.goal);
    const note = [
      this.projectNotes,
      this.modeNote(),
      this.runNote(),
      this.todoSeen && TODO_FORMAT,
    ].filter(Boolean).join('\n\n');
    // A denied tool is not offered at all, so the model cannot try to use it
    // (opencode isActionDenied drives tool discovery the same way).
    const tools = this.policy.visibleTools(this.cfg.explore === false ? TOOL_DEFS : [...TOOL_DEFS, EXPLORE_DEF]);
    if (this.run) tools.push(TASK_STATUS_DEF);
    else if (this.policy.interactive) {
      tools.push(ASK_USER_DEF);
      if (this.policy.mode.name === 'plan') tools.push(PRESENT_PLAN_DEF);
    }
    return { system: { role: 'system', content: note ? `${SYSTEM_PROMPT}\n\n${note}` : SYSTEM_PROMPT }, tools };
  }

  /** What the user types while the agent works joins the next step, so a
   *  correction arrives before the wrong thing is finished. Returns false
   *  when the line was an order to stop. Other commands wait for the end. */
  deliverQueued() {
    if (this.converting) return true; // not a conversation with the user
    const stop = /^[/:](todo|goal)\s+(stop|pause|clear|off)$/i;
    if (this.run && this.queuedInputs.some((t) => stop.test(t))) {
      this.queuedInputs = this.queuedInputs.filter((t) => !stop.test(t));
      this.pauseRun('paused by you');
      return false;
    }
    for (const text of this.queuedInputs.filter((t) => !/^[/:]/.test(t))) {
      this.renderer.append([`${paint('accent', '❯', this.palette, { bold: true })} ${text}`]);
      this.transcriptLog.push({ role: 'user', text });
      this.addNote(`[Message typed by the user while you were working]\n${text}`);
    }
    this.queuedInputs = this.queuedInputs.filter((t) => /^[/:]/.test(t));
    return true;
  }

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
    // In an unattended run nobody else would notice a job that hangs.
    if (!(this.cfg.jobCheckins || this.run?.unattended) || job.epoch !== this.jobEpoch) return;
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
    const deciding = this.run?.waiting;
    if (deciding || this.wakePaused || (!this.run && this.autoWakes >= this.cfg.jobWakeLimit)) {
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
  addNote(text, messages = this.messages) {
    const last = messages[messages.length - 1];
    if ((last?.role === 'user' || last?.role === 'tool') && typeof last.content === 'string') {
      last.content += `\n\n${text}`;
    } else {
      messages.push({ role: 'user', content: text });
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

  async agentLoop() {
    this.running = true;
    this.failed = false;
    this.abort = new AbortController();
    this.policy.resetTurn(); // a fresh message starts with nothing skipped
    this.renderer.setBusy(true, 'thinking');

    // A turn can take long. Until it ends, MetaMonitor sees here what is being
    // worked on, and the request outlives a crash.
    this.saveSession();
    this.nudges = 0;
    this.retries = 0;
    this.compactFailures = 0;
    const began = Date.now();
    this.discoverWindow?.();

    // Asked again at every step: a TODO run has no limit, and may end midway.
    const maxSteps = () => (this.run ? Infinity : this.cfg.maxSteps || 50);
    if (this.run) this.run.idle = 0;
    let result = 'continue';
    try {
      for (let i = 0; i < maxSteps() && result === 'continue'; i++) {
        if (!this.deliverQueued()) { result = 'done'; break; }
        this.deliverNotices();
        result = await this.turn();
        // A job ended while the model was writing its goodbye.
        if (result === 'done' && !this.converting && this.liveNotices().some((n) => n.wake)) result = 'continue';
      }
      if (result === 'interrupted') {
        this.wakePaused = true;
        if (this.converting) this.converting.ended = 'stopped';
        else if (this.run) this.pauseRun('interrupted');
      }
      if (result === 'continue') {
        this.renderer.endStream();
        this.renderer.appendText(paint('warn',
          `  ■ paused after ${maxSteps()} steps, the task may not be finished — type "continue" to go on ("maxSteps" in the config sets the limit)`, this.palette));
      }
    } catch (err) {
      this.handleError(err);
      result = err.name === 'AbortError' ? 'interrupted' : 'failed';
      if (this.converting) this.converting.ended = 'error';
      else if (this.run) {
        this.pauseRun(`the model could not be reached: ${err.message.slice(0, 120)}`);
      }
    } finally {
      this.running = false;
      this.abort = null;
      if (!this.run && Date.now() - began > 30_000 && !this.queuedInputs.length) this.notifyUser('Ready', this.goal);
      this.renderer.setBusy(false);
      this.renderer.endStream();
      this.repairToolCalls();
      this.updateStatus();
      this.saveSession();
      this.refreshPrompt();
      this.hooksDone({ interrupted: 'stopped', failed: 'failed', continue: 'paused' }[result] || (this.pausedRun ? 'paused' : 'done'));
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

  /** One step: a request, and the tool calls in its answer. Returns 'continue'
   *  when another step should follow, 'done' or 'interrupted'. */
  async turn(attempt = 0) {
    if (attempt === 0) await this.makeRoom().catch((err) => this.orAbort(err));
    if (this.abort?.signal.aborted) return 'interrupted';
    let reply;
    try { reply = await this.request(); } catch (err) { return this.afterFailure(err, attempt); }
    this.renderer.endStream();
    this.retries = 0;

    const { text, native } = reply;
    if (reply.stop === 'refusal' || reply.stop === 'content_filter') return this.afterRefusal(reply);
    // Half a command must never run.
    const truncated = TRUNCATED.has(reply.stop);
    const cutCall = truncated && reply.toolCalls.some((tc) => !isJson(tc.function.arguments));
    const toolCalls = cutCall ? [] : reply.toolCalls;
    if (!toolCalls.length && (truncated || !text.trim())) return this.askForRest({ text, truncated, cutCall });
    this.nudges = 0;

    this.messages.push({
      role: 'assistant', content: text || null,
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      ...(native ? { native } : {}), // for the model that wrote it, see src/llm.js
    });
    if (text) this.transcriptLog.push({ role: 'assistant', text });

    if (!toolCalls.length) {
      if (!this.run) return 'done';
      this.run.idle += 1;
      return this.keepGoing();
    }
    // A step with real work in it shows the TODO run is alive.
    const working = toolCalls.some((tc) => tc.function.name !== 'task_status');
    if (this.run) {
      this.run.idle = working ? 0 : this.run.idle + 1;
      if (working) this.run.worked = true;
    }
    const result = await this.runToolCalls(toolCalls);
    if (result === 'review') return this.review();
    if (!result && this.run?.idle >= MAX_IDLE_REPLIES) return this.keepGoing();
    return result || 'continue';
  }

  /** Send the conversation and show the answer as it comes in. Returns
   *  { text, toolCalls, stop, why, native }. */
  async request() {
    const { system, tools } = this.requestFrame();
    // The server counts the system prompt and the tool schemas too, and neither
    // is in this.messages: carry their size as a constant on top of its number.
    this.ctx.overhead = estimateTokens([system]) + Math.ceil(JSON.stringify(tools).length / 4);
    const sentCount = this.messages.length;
    const reply = { text: '', toolCalls: [], stop: null, why: '', native: null };
    let streamed = false;

    for await (const ev of chatStream(this.cfg, { messages: [system, ...this.messages], tools, signal: this.abort.signal })) {
      if (ev.type === 'text') {
        if (!streamed) { this.renderer.beginStream(); streamed = true; }
        reply.text += ev.text;
        this.renderer.streamChunk(ev.text);
      } else if (ev.type === 'tool_calls') {
        reply.toolCalls.push(...ev.tool_calls);
      } else if (ev.type === 'tool_call') {
        reply.toolCalls.push(ev.tool_call);
      } else if (ev.type === 'stop') {
        reply.stop = ev.reason;
        reply.why = ev.detail || '';
      } else if (ev.type === 'native') {
        reply.native = ev.native;
      } else if (ev.type === 'refused') {
        this.renderer.appendText(paint('dim', `  (this server does not take ${REFUSED[ev.name]}: going on without)`, this.palette));
      } else if (ev.type === 'usage') {
        this.countUsage(ev.usage);
        if (ev.usage.prompt_tokens) {
          // The true size of a true prompt. Everything appended after this
          // request is the only part the estimate has to carry.
          this.ctx.reported = ev.usage.prompt_tokens;
          this.ctx.reportedAt = sentCount;
        }
      }
    }
    return reply;
  }

  /** A request failed: stop, try again, or make the conversation fit. Throws
   *  what none of that helps against. */
  async afterFailure(err, attempt) {
    if (err.name === 'AbortError') return this.interrupted();
    if (await this.retryPause(err)) return this.turn(attempt);
    if (this.abort?.signal.aborted) return 'interrupted';
    if (!(err instanceof LLMError) || !this.cfg.autoCompact || !isContextOverflow(err.message)) throw err;

    // The server said no to the size of the conversation. Believe the number
    // in its message, shrink, send once.
    this.renderer.endStream();
    const stated = contextLimitFromError(err.message);
    this.learnWindow(stated || Math.floor((this.ctx.window || this.contextUsed()) * 0.8), { store: Boolean(stated) });
    if (attempt === 0 && await this.compact({ auto: true, overflow: true })) {
      this.renderer.appendText(paint('dim', `  ↻ prompt did not fit ${formatTokens(this.ctx.window)} tokens — compacted and retrying`, this.palette));
      return this.turn(1);
    }
    this.renderer.appendText(paint('dim', `  (window taken as ${formatTokens(this.ctx.window)} — /compact when you can)`, this.palette));
    throw err;
  }

  /** The provider declined to answer. Asking again gets the same answer, and a
   *  tool call in such a reply may be half of one. */
  afterRefusal({ text, why }) {
    if (text.trim()) this.messages.push({ role: 'assistant', content: text });
    this.renderer.appendText(paint('warn', `  ■ the provider declined this request${why ? `: ${why}` : ''} — rephrase it, or switch with /model`, this.palette));
    if (this.run) this.pauseRun('the provider declined the request');
    return 'done';
  }

  /** A reply cut off by the output limit, or an empty one, is not the end of
   *  the task: ask for the rest instead of stopping without a word. */
  askForRest({ text, truncated, cutCall }) {
    if (text.trim() || cutCall) this.messages.push({ role: 'assistant', content: text || '(tool call cut off)' });
    if (text.trim()) this.transcriptLog.push({ role: 'assistant', text });
    const what = truncated ? 'the reply was cut off by the output limit' : 'the model sent an empty reply';
    if (this.nudges >= MAX_NUDGES) {
      this.renderer.appendText(paint('warn', `  ■ stopped: ${what} ${MAX_NUDGES + 1} times in a row`, this.palette));
      this.endRun('failed', what);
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

  /** Say on the screen that the user stopped it. */
  interrupted() {
    this.renderer.endStream(); // commit partial text before the note
    this.renderer.appendText(paint('dim', '— interrupted —', this.palette, { italic: true }));
    return 'interrupted';
  }

  /** It is the user's turn: run their hooks for that, without waiting. */
  hooksDone(state) {
    if (!this.cfg.hooks?.done.length || this.converting || this.queuedInputs.length) return;
    if (state === 'done' && this.liveNotices().some((n) => n.wake)) return;
    // A run goes on by itself when its jobs end.
    if (state === 'done' && this.run && this.jobs.running().some((j) => j.epoch === this.jobEpoch)) return;
    this.hooksBusy = whenDone(this.cfg.hooks, state, this.goal, { cwd: this.cwd }).then((problems) => {
      for (const p of problems) this.renderer.appendText(paint('warn', `  ${p}`, this.palette));
    }).finally(() => { this.hooksBusy = null; });
  }

  countUsage(u) {
    this.usage.prompt += u.prompt_tokens || 0;
    this.usage.completion += u.completion_tokens || 0;
    this.usage.cached = (this.usage.cached || 0) + (u.cached_tokens || 0);
  }

  /** After a failed request: wait and return true when it is worth sending
   *  again. An unattended run is patient, since nobody is there to retry. */
  async retryPause(err) {
    const patient = Boolean(this.run) && !this.converting;
    const again = isTransient(err)
      || (patient && !(err instanceof LLMError) && err.message === 'fetch failed');
    const limit = this.cfg.maxRetries ?? (patient ? 12 : 4);
    if (!again || this.retries >= limit) return false;
    this.retries += 1;
    const base = this.cfg.retryBaseMs ?? 2000;
    const ms = err.retryAfterMs || Math.min(base * 2 ** (this.retries - 1), 300_000);
    this.renderer.endStream();
    this.renderer.appendText(paint('warn', `  ↻ ${err.message.slice(0, 200)} — trying again${ms >= 1000 ? ` in ${formatDuration(ms)}` : ''} (${this.retries}/${limit})`, this.palette));
    this.renderer.setBusy(true, 'waiting');
    await new Promise((done) => {
      const timer = setTimeout(done, ms);
      this.abort?.signal.addEventListener('abort', () => { clearTimeout(timer); done(); }, { once: true });
    });
    this.renderer.setBusy(true, 'thinking');
    return !this.abort?.signal.aborted;
  }

  /** Bell and desktop notification: the user is probably in another window. */
  notifyUser(title, text = '') {
    if (!this.cfg.notify) return;
    this.term?.bell?.();
    try {
      spawn('notify-send', ['-a', 'LaCLI', `LaCLI: ${title}`, String(text).slice(0, 200)], { stdio: 'ignore', detached: true })
        .on('error', () => {}).unref();
    } catch { /* no desktop */ }
  }

  handleError(err) {
    this.failed = true;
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
};
