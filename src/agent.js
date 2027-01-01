// ---------------------------------------------------------------------------
// The agent loop: model requests, tool calls, job news, endings.
// ---------------------------------------------------------------------------

import { spawn } from 'node:child_process';

import { chatStream, LLMError, TRUNCATED } from './llm.js';
import { formatDuration, lastLines } from './jobs.js';
import { paint } from './theme.js';
import { TODO_FORMAT, TASK_STATUS_DEF, mentionsTodo } from './todo.js';
import { TOOL_DEFS, runTool } from './tools.js';
import { afterTool, beforeTool, hooksFor, whenDone } from './hooks.js';
import { folderNotes } from './instructions.js';
import { EXPLORE_DEF, explore, sideBySide } from './explore.js';
import { estimateTokens, contextLimitFromError, isContextOverflow, formatTokens } from './context.js';
import { MAX_IDLE_REPLIES } from './runs.js';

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

/** Tools that can change files nobody names. */
const COMMANDS = new Set(['bash', 'mcp_call']);

/** Optional parts of a request, in words (OPTIONAL in src/llm.js). */
const REFUSED = {
  history: 'earlier reasoning back', effort: 'an effort setting', thinking: 'a thinking setting',
  cache: 'cache marks', usage: 'usage reports', limit: 'this output limit',
};

// Consecutive replies LaCLI will ask the model to finish or repeat by itself.
const MAX_NUDGES = 2;
// What a refusal says back to the model. Goose's DECLINED_RESPONSE exists
// because a bare "denied" makes a model retry with a variation forever; opencode
// does the same with a CorrectedError ("the user declined this tool call").
const DECLINED_RESPONSE = 'The user declined this tool call. Do not retry it or reword it to get around the decline. '
  + 'If there is no alternative way to continue, say what you needed and stop.';
const DENIED_PREFIX = 'This action is not available in the current approval mode, so it was not attempted. '
  + 'Do not retry it or reword it to get around the restriction.';

export function toolOutputLines(text, palette) {
  const shown = text.length > 600 ? text.slice(0, 600) + '\n…' : text;
  return shown.split('\n').map((l) => paint('dim', `  │ ${l}`, palette));
}

/** The lines an edit takes out and puts in, for a look at it. */
export function changePreview(args, palette, max = 12) {
  const side = (text, mark, role) => {
    const lines = String(text ?? '').split('\n');
    return [
      ...lines.slice(0, max).map((l) => paint(role, `  │ ${mark} ${l}`, palette)),
      ...(lines.length > max ? [paint('dim', `  │   … ${lines.length - max} more lines`, palette)] : []),
    ];
  };
  return [...side(args?.old_string, '-', 'err'), ...side(args?.new_string, '+', 'accent2')];
}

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

  async turn(attempt = 0) {
    if (attempt === 0) await this.makeRoom().catch((err) => this.orAbort(err));
    if (this.abort?.signal.aborted) return 'interrupted';
    const { system, tools } = this.requestFrame();
    const apiMessages = [system, ...this.messages];
    // The server counts the system prompt and the tool schemas too, and neither
    // is in this.messages: carry their size as a constant on top of its number.
    this.ctx.overhead = estimateTokens([apiMessages[0]])
      + Math.ceil(JSON.stringify(tools || []).length / 4);
    const sentCount = this.messages.length;

    let textBuf = '';
    let toolCalls = [];
    let streamed = false;
    let stop = null;
    let why = '';
    let native = null;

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
          why = ev.detail || '';
        } else if (ev.type === 'native') {
          native = ev.native;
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
    } catch (err) {
      if (err.name === 'AbortError') {
        this.renderer.endStream(); // commit partial text before the note
        this.renderer.appendText(paint('dim', '— interrupted —', this.palette, { italic: true }));
        return 'interrupted';
      }
      if (await this.retryPause(err)) return this.turn(attempt);
      if (this.abort?.signal.aborted) return 'interrupted';
      // The other failure an over-long transcript causes: the server said no to
      // the size of it. Believe the number in its message, shrink, send once.
      if (err instanceof LLMError && this.cfg.autoCompact && isContextOverflow(err.message)) {
        this.renderer.endStream();
        this.learnWindow(
          contextLimitFromError(err.message)
          || Math.floor((this.ctx.window || this.contextUsed()) * 0.8),
          { store: Boolean(contextLimitFromError(err.message)) },
        );
        const shrank = attempt === 0 && await this.compact({ auto: true, overflow: true });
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

    // The provider declined to answer. Asking again gets the same answer, and a
    // tool call in such a reply may be half of one.
    if (stop === 'refusal' || stop === 'content_filter') {
      if (textBuf.trim()) this.messages.push({ role: 'assistant', content: textBuf });
      this.renderer.appendText(paint('warn', `  ■ the provider declined this request${why ? `: ${why}` : ''} — rephrase it, or switch with /model`, this.palette));
      if (this.run) this.pauseRun('the provider declined the request');
      return 'done';
    }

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
    this.nudges = 0;

    const assistantMsg = { role: 'assistant', content: textBuf || null };
    if (toolCalls.length) assistantMsg.tool_calls = toolCalls;
    if (native) assistantMsg.native = native; // for the model that wrote it, see src/llm.js
    this.messages.push(assistantMsg);
    if (textBuf) this.transcriptLog.push({ role: 'assistant', text: textBuf });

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
    let signal = null;
    const helpers = new Map(); // explore calls under way, by call

    // Execute tools.
    for (const [at, tc] of toolCalls.entries()) {
      const name = tc.function.name;
      let args;
      try { args = JSON.parse(tc.function.arguments || '{}'); } catch { args = {}; }
      const summary = this.toolSummary(name, args);

      // A signal to LaCLI, not an action: nothing to approve.
      if (name === 'task_status') {
        const [text, result] = this.run ? this.taskStatus(args || {}) : ['No run is active.', null];
        this.messages.push({ role: 'tool', tool_call_id: tc.id, content: text });
        signal = result || signal;
        continue;
      }

      if (name === 'ask_user' || name === 'present_plan') {
        const [text, result] = name === 'ask_user' ? await this.askUser(args || {}) : await this.presentPlan(args || {});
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
        if (decision.unattended && this.run?.refused) {
          const line = `${summary.split('\n')[0].slice(0, 140)} — ${decision.reason.replace(/^.*?: /, '')}`;
          if (!this.run.refused.includes(line)) this.run.refused.push(line);
        }
        continue;
      }

      const reason = await beforeTool(this.cfg.hooks, name, args, { cwd: this.cwd, signal: this.abort?.signal });
      if (this.abort?.signal.aborted) {
        this.renderer.appendText(paint('dim', '— interrupted —', this.palette, { italic: true }));
        return 'interrupted';
      }
      if (reason) {
        this.messages.push({ role: 'tool', tool_call_id: tc.id, content: `Not run: a hook of the user refuses this call. Do not look for a way around it. It says:\n${reason}` });
        this.transcriptLog.push({ role: 'tool', text: `refused by a hook: ${summary}\n${reason.slice(0, 600)}` });
        this.renderer.appendText(paint('warn', `  ⊘ ${summary} — refused by a hook: ${reason.split('\n')[0].slice(0, 200)}`, this.palette));
        continue;
      }

      let approved = decision.effect === 'allow';
      if (!approved) approved = await this.confirmTool(name, summary, args, decision);
      if (!approved) {
        // Say so: a modal that vanishes with no trace reads as a hung agent.
        this.renderer.appendText(paint('dim', `  ⊘ ${summary} — ${
          this.policy.skippedTurn ? 'skipped for this turn' : 'declined'}`, this.palette));
        this.messages.push({ role: 'tool', tool_call_id: tc.id, content: this.declined() });
        this.transcriptLog.push({ role: 'tool', text: `denied: ${summary}` });
        continue;
      }

      // Same call three times in a row with nobody watching: stop treating it
      // as routine and ask (goose RepetitionInspector, opencode V1 doom_loop).
      // Only silently-allowed calls are counted: an ask the human answered is
      // already a human in the loop, and yolo asks nothing at all.
      const quiet = approved && decision.effect === 'allow' && this.policy.watchesRepeats();
      if (quiet && this.policy.noteRepeat(decision.key)) {
        if (this.policy.unattended || !this.policy.interactive) {
          this.messages.push({ role: 'tool', tool_call_id: tc.id, content: 'Not run: this is the same call for the third time in a row, and its result will not change. Look at the earlier results and try something else.' });
          this.renderer.appendText(paint('dim', `  ⊘ ${summary} — third identical call, skipped`, this.palette));
          continue;
        }
        const again = await this.confirmTool(name, summary, args, {
          ...decision, required: true, save: [], reason: 'repeated identical call',
        });
        if (!again) {
          this.renderer.appendText(paint('dim', `  ⊘ ${summary} — declined`, this.palette));
          this.messages.push({ role: 'tool', tool_call_id: tc.id, content: this.declined() });
          this.transcriptLog.push({ role: 'tool', text: `denied: ${summary}` });
          continue;
        }
      }

      if (name === 'explore') {
        if (!helpers.has(tc)) this.startHelpers(toolCalls.slice(at), helpers);
        const res = await helpers.get(tc).catch((err) => this.orAbort(err));
        if (!res || this.abort?.signal.aborted) {
          this.renderer.appendText(paint('dim', '— interrupted —', this.palette, { italic: true }));
          return 'interrupted';
        }
        const head = `${summary.slice(0, 200)} (${res.calls.length} calls in ${res.steps} steps)`;
        this.renderer.appendTool(paint(res.failed ? 'warn' : 'dim', `  ⚙ ${head}`, this.palette),
          [...res.calls.slice(0, 40).map((c) => paint('dim', `  │ · ${c}`, this.palette)), ...toolOutputLines(res.report, this.palette)]);
        this.transcriptLog.push({ role: 'tool', text: `${head}\n${res.report.slice(0, 600)}` });
        this.messages.push({ role: 'tool', tool_call_id: tc.id, content: res.report + await this.hooksAfter(name, args, res.report) });
        this.updateStatus();
        continue;
      }

      const waived = this.policy.lastWaived;
      if (name === 'write' || name === 'edit') this.undo?.keep(this.cwd, args?.path, this.goal);
      const before = COMMANDS.has(name) ? await this.snapshot() : null;
      const output = await runTool(name, tc.function.arguments, {
        cwd: this.cwd, jobs: this.jobs, signal: this.abort?.signal, goal: this.goal, epoch: this.jobEpoch,
        writeFolders: this.policy.folders(), approved: true, editChecks: this.cfg.editChecks,
      });
      // Before /undo looks: what a formatter does belongs to the change.
      const hooked = await this.hooksAfter(name, args, output);
      if (name === 'write' || name === 'edit') this.undo?.written();
      if (before) await this.noteChanges(before);
      this.updateStatus();
      const shown = output.length > 600 ? output.slice(0, 600) + '\n…' : output;
      const lines = toolOutputLines(output, this.palette);
      if (name === 'edit' && !output.startsWith('Error')) lines.push(...changePreview(args, this.palette));
      if (waived) {
        lines.unshift(paint('warn', `  │ ⚠ yolo ran this despite: ${waived}`, this.palette));
        this.policy.lastWaived = null;
      }
      this.renderer.appendTool(
        paint('dim', `  ⚙ ${summary}`, this.palette),
        lines,
      );
      this.transcriptLog.push({ role: 'tool', text: `${summary}\n${shown}` });
      const notes = this.cfg.instructions === false ? { text: '', files: [] } : folderNotes(name, args, {
        cwd: this.cwd, messages: this.messages, window: this.ctx.window, allowed: (file) => this.policy.opensFreely(file),
      });
      if (notes.files.length) this.renderer.appendText(paint('dim', `  instructions: ${notes.files.join(', ')}`, this.palette));
      this.messages.push({ role: 'tool', tool_call_id: tc.id, content: output + hooked + notes.text });
      // Esc during a tool stops here; repairToolCalls answers the other calls.
      if (this.abort?.signal.aborted) {
        this.renderer.appendText(paint('dim', '— interrupted —', this.palette, { italic: true }));
        return 'interrupted';
      }
    }
    if (signal === 'review') return this.review();
    if (!signal && this.run?.idle >= MAX_IDLE_REPLIES) return this.keepGoing();
    return signal || 'continue';
  }

  /** Run the user's hooks after a tool call; returns what the model is told. */
  async hooksAfter(name, args, output) {
    const { text, lines } = await afterTool(this.cfg.hooks, name, args, output, { cwd: this.cwd, signal: this.abort?.signal });
    for (const line of lines) this.renderer.appendText(paint(line.startsWith('hook failed') ? 'warn' : 'dim', `  ${line}`, this.palette));
    return text;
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

  /** Start the explore call that is due and those right after it, side by side.
   *  Only those that need no answer of the user; one that does starts alone. */
  startHelpers(calls, helpers) {
    const due = [];
    for (const tc of calls) {
      if (tc.function.name !== 'explore') break;
      if (due.length && (this.policy.decide('explore', {}).effect !== 'allow' || hooksFor(this.cfg.hooks?.before, 'explore', {}, this.cwd).length)) break;
      due.push(tc);
    }
    const doing = new Map();
    const show = (tc, text) => {
      if (text) doing.set(tc, text); else doing.delete(tc);
      const many = doing.size > 1 ? `${doing.size} helpers, ` : '';
      this.renderer.setBusy(true, doing.size ? `exploring · ${many}${[...doing.values()].at(-1).slice(0, 70)}` : 'thinking');
    };
    const runs = sideBySide(due.map((tc) => async () => {
      let task = '';
      try { task = String(JSON.parse(tc.function.arguments || '{}')?.task || '').trim(); } catch { /* as if it had none */ }
      if (!task) return { report: 'Error: explore needs a task', calls: [], steps: 0, failed: 'no task' };
      show(tc, 'starting');
      try {
        return await explore(this.cfg, task, {
          cwd: this.cwd, rules: this.cfg.permissionRules || [], window: this.ctx.window, signal: this.abort?.signal,
          before: (tool, args) => beforeTool(this.cfg.hooks, tool, args, { cwd: this.cwd, signal: this.abort?.signal }),
          onCall: (text) => show(tc, text), onUsage: (u) => this.countUsage(u),
        });
      } finally { show(tc, ''); }
    }));
    due.forEach((tc, i) => { runs[i].catch(() => {}); helpers.set(tc, runs[i]); });
  }

  /** The project before or after a command, for /undo. */
  async snapshot() {
    const state = await this.snapshots?.capture();
    if (this.snapshots?.off && !this.snapshotsOffSaid) {
      this.snapshotsOffSaid = true;
      this.renderer.appendText(paint('dim', `  /undo covers only the write and edit tools here: ${this.snapshots.off}`, this.palette));
    }
    return state ?? null;
  }

  async noteChanges(before) {
    const after = await this.snapshot();
    if (!after) return;
    try { this.undo.command(await this.snapshots.diff(before, after), this.goal); } catch { /* then /undo does not know of it */ }
  }

  /** What a refusal tells the model, with the user's own words if there are any. */
  declined() {
    const why = this.declineNote;
    this.declineNote = '';
    return why ? `The user declined this tool call and says: ${why}` : DECLINED_RESPONSE;
  }

  /** After a failed request: wait and return true when it is worth sending
   *  again. An unattended run is patient, since nobody is there to retry. */
  async retryPause(err) {
    const patient = Boolean(this.run) && !this.converting;
    const status = err.status || 0;
    const again = err.retryable || [408, 429, 500, 502, 503, 504, 529].includes(status)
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
      case 'explore': return `explore: ${String(args.task || '').split('\n')[0]}`;
      case 'mcp_servers': return 'mcp servers';
      case 'mcp_tools': return `mcp tools ${args.server || ''}`.trim();
      case 'mcp_call': return `mcp ${args.server || ''}.${args.tool || ''}`;
      default: return name;
    }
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
