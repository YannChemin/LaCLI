// ---------------------------------------------------------------------------
// What happens with the tool calls in an answer. Each one passes, in order:
// the rules, the user's `before` hooks, the question to the user, the check
// for a call that repeats. Then it runs, and its result goes to the screen,
// to the transcript and to the model.
// ---------------------------------------------------------------------------

import { explore, sideBySide } from './explore.js';
import { afterTool, beforeTool, hooksFor } from './hooks.js';
import { folderNotes } from './instructions.js';
import { paint } from './theme.js';
import { runTool } from './tools.js';

/** Tools that can change files nobody names. */
const COMMANDS = new Set(['bash', 'mcp_call']);

// What a refusal says back to the model. Goose's DECLINED_RESPONSE exists
// because a bare "denied" makes a model retry with a variation forever; opencode
// does the same with a CorrectedError ("the user declined this tool call").
const DECLINED_RESPONSE = 'The user declined this tool call. Do not retry it or reword it to get around the decline. '
  + 'If there is no alternative way to continue, say what you needed and stop.';
const DENIED_PREFIX = 'This action is not available in the current approval mode, so it was not attempted. '
  + 'Do not retry it or reword it to get around the restriction.';

/** As much of an output as the screen and the transcript get. */
const beginning = (text) => (text.length > 600 ? `${text.slice(0, 600)}\n…` : text);

export function toolOutputLines(text, palette) {
  return beginning(text).split('\n').map((l) => paint('dim', `  │ ${l}`, palette));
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

/** The arguments of a call; none when they cannot be read. */
function argsOf(toolCall) {
  try { return JSON.parse(toolCall.function.arguments || '{}') || {}; } catch { return {}; }
}

export const ToolCalls = (Base) => class extends Base {
  /** Run the calls one after the other. Returns what the last signal among
   *  them asks for ('review', 'done', ...), 'interrupted', or null. */
  async runToolCalls(toolCalls) {
    const helpers = new Map(); // explore calls under way, by call
    let signal = null;
    for (const [at, tc] of toolCalls.entries()) {
      const { name } = tc.function;
      const args = argsOf(tc);
      const call = { tc, name, args, summary: this.toolSummary(name, args) };

      const own = await this.ownTool(call);
      if (own) {
        this.answer(call, own[0]);
        signal = own[1] || signal;
        continue;
      }
      if (!await this.mayRun(call)) {
        if (this.abort?.signal.aborted) return this.interrupted();
        continue;
      }
      if (name === 'explore') {
        if (!helpers.has(tc)) this.startHelpers(toolCalls.slice(at), helpers);
        await this.finishHelper(call, helpers.get(tc));
      } else await this.execute(call);
      // Esc during a tool stops here; repairToolCalls answers the other calls.
      if (this.abort?.signal.aborted) return this.interrupted();
    }
    return signal;
  }

  /** What the model gets as the result of a call. */
  answer({ tc }, content) {
    this.messages.push({ role: 'tool', tool_call_id: tc.id, content });
  }

  /** Signals to LaCLI and questions to the user are no actions, so there is
   *  nothing to approve. Returns [answer, signal], or null for other tools. */
  ownTool({ name, args }) {
    if (name === 'task_status') return this.run ? this.taskStatus(args) : ['No run is active.', null];
    if (name === 'ask_user') return this.askUser(args);
    if (name === 'present_plan') return this.presentPlan(args);
    return null;
  }

  /** Whether a call may run. When not, the model and the user have been told. */
  async mayRun(call) {
    const { name, args, summary } = call;
    const decision = this.policy.decide(name, args);

    // The rules deny it. Nobody is asked: a denied tool is not even offered,
    // so the model tried something that is not available.
    if (decision.effect === 'deny') {
      this.noteRefused(decision, summary);
      return this.refuse(call, {
        model: `${DENIED_PREFIX}${decision.reason ? ` (${decision.reason})` : ''}`,
        screen: `denied (${decision.reason || 'policy'})`,
        log: `denied: ${summary} — ${decision.reason || 'denied'}`,
      });
    }

    const reason = await beforeTool(this.cfg.hooks, name, args, this.hookContext());
    if (this.abort?.signal.aborted) return false;
    if (reason) {
      return this.refuse(call, {
        model: `Not run: a hook of the user refuses this call. Do not look for a way around it. It says:\n${reason}`,
        screen: `refused by a hook: ${reason.split('\n')[0].slice(0, 200)}`,
        log: `refused by a hook: ${summary}\n${reason.slice(0, 600)}`,
        role: 'warn',
      });
    }

    if (decision.effect !== 'allow') {
      if (await this.confirmTool(name, summary, args, decision)) return true;
      // Say so: a modal that vanishes with no trace reads as a hung agent.
      return this.refuse(call, { model: this.declined(), screen: this.policy.skippedTurn ? 'skipped for this turn' : 'declined' });
    }

    // Same call three times in a row with nobody watching: stop treating it
    // as routine and ask (goose RepetitionInspector, opencode V1 doom_loop).
    // Only silently-allowed calls are counted: an ask the human answered is
    // already a human in the loop, and yolo asks nothing at all.
    if (!this.policy.watchesRepeats() || !this.policy.noteRepeat(decision.key)) return true;
    if (this.policy.unattended || !this.policy.interactive) {
      return this.refuse(call, {
        model: 'Not run: this is the same call for the third time in a row, and its result will not change. Look at the earlier results and try something else.',
        screen: 'third identical call, skipped',
      });
    }
    if (await this.confirmTool(name, summary, args, { ...decision, required: true, save: [], reason: 'repeated identical call' })) return true;
    return this.refuse(call, { model: this.declined(), screen: 'declined' });
  }

  /** Tell everybody that a call does not run. Returns false. */
  refuse(call, { model, screen, log = `denied: ${call.summary}`, role = 'dim' }) {
    this.answer(call, model);
    this.transcriptLog.push({ role: 'tool', text: log });
    this.renderer.appendText(paint(role, `  ⊘ ${call.summary} — ${screen}`, this.palette));
    return false;
  }

  /** What an unattended run could not do is listed at its end. */
  noteRefused(decision, summary) {
    if (!decision.unattended || !this.run?.refused) return;
    const line = `${summary.split('\n')[0].slice(0, 140)} — ${decision.reason.replace(/^.*?: /, '')}`;
    if (!this.run.refused.includes(line)) this.run.refused.push(line);
  }

  /** Run a call that may run, and pass its result on. */
  async execute(call) {
    const { tc, name, args, summary } = call;
    const { lastWaived: waived } = this.policy;
    const changes = name === 'write' || name === 'edit';
    if (changes) this.undo?.keep(this.cwd, args.path, this.goal);
    const before = COMMANDS.has(name) ? await this.snapshot() : null;
    const output = await runTool(name, tc.function.arguments, {
      cwd: this.cwd, jobs: this.jobs, signal: this.abort?.signal, goal: this.goal, epoch: this.jobEpoch,
      writeFolders: this.policy.folders(), approved: true, editChecks: this.cfg.editChecks,
    });
    // Before /undo looks: what a formatter does belongs to the change.
    const hooked = await this.hooksAfter(name, args, output);
    if (changes) this.undo?.written();
    if (before) await this.noteChanges(before);
    this.updateStatus();

    const lines = toolOutputLines(output, this.palette);
    if (name === 'edit' && !output.startsWith('Error')) lines.push(...changePreview(args, this.palette));
    if (waived) {
      lines.unshift(paint('warn', `  │ ⚠ yolo ran this despite: ${waived}`, this.palette));
      this.policy.lastWaived = null;
    }
    this.renderer.appendTool(paint('dim', `  ⚙ ${summary}`, this.palette), lines);
    this.transcriptLog.push({ role: 'tool', text: `${summary}\n${beginning(output)}` });
    this.answer(call, output + hooked + this.notesFor(name, args));
  }

  /** The notes of the folders a call used, for the model. */
  notesFor(name, args) {
    if (this.cfg.instructions === false) return '';
    const { text, files } = folderNotes(name, args, {
      cwd: this.cwd, messages: this.messages, window: this.ctx.window, allowed: (file) => this.policy.opensFreely(file),
    });
    if (files.length) this.renderer.appendText(paint('dim', `  instructions: ${files.join(', ')}`, this.palette));
    return text;
  }

  hookContext() { return { cwd: this.cwd, signal: this.abort?.signal }; }

  /** Run the user's hooks after a tool call; returns what the model is told. */
  async hooksAfter(name, args, output) {
    const { text, lines } = await afterTool(this.cfg.hooks, name, args, output, this.hookContext());
    for (const line of lines) this.renderer.appendText(paint(line.startsWith('hook failed') ? 'warn' : 'dim', `  ${line}`, this.palette));
    return text;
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
      const task = String(argsOf(tc).task || '').trim();
      if (!task) return { report: 'Error: explore needs a task', calls: [], steps: 0, failed: 'no task' };
      show(tc, 'starting');
      try {
        return await explore(this.cfg, task, {
          cwd: this.cwd, rules: this.cfg.permissionRules || [], window: this.ctx.window, signal: this.abort?.signal,
          before: (tool, args) => beforeTool(this.cfg.hooks, tool, args, this.hookContext()),
          onCall: (text) => show(tc, text), onUsage: (u) => this.countUsage(u),
        });
      } finally { show(tc, ''); }
    }));
    due.forEach((tc, i) => { runs[i].catch(() => {}); helpers.set(tc, runs[i]); });
  }

  /** Wait for a helper and pass its report on. */
  async finishHelper(call, helper) {
    const res = await helper.catch((err) => ({ report: `Error: ${err.message}`, calls: [], steps: 0, failed: err.message }));
    if (this.abort?.signal.aborted) return;
    const head = `${call.summary.slice(0, 200)} (${res.calls.length} calls in ${res.steps} steps)`;
    this.renderer.appendTool(paint(res.failed ? 'warn' : 'dim', `  ⚙ ${head}`, this.palette),
      [...res.calls.slice(0, 40).map((c) => paint('dim', `  │ · ${c}`, this.palette)), ...toolOutputLines(res.report, this.palette)]);
    this.transcriptLog.push({ role: 'tool', text: `${head}\n${beginning(res.report)}` });
    this.answer(call, res.report + await this.hooksAfter(call.name, call.args, res.report));
    this.updateStatus();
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

  /** Tell /undo what a command changed. */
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

  /** A call in one line, for the screen. */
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
};
