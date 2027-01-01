// ---------------------------------------------------------------------------
// The approval questions, and the commands that change what is asked.
// ---------------------------------------------------------------------------

import { CONFIG_PATH, PERMISSIONS_PATH } from './config.js';
import { describeWriteFolders, folderCoversPath, modeNamed, MODES, normalizeWriteFolder } from './policy.js';
import { renderMarkdown } from './renderer.js';
import { LineEditor } from './terminal.js';
import { paint } from './theme.js';
import { changePreview } from './toolcalls.js';

export const Approvals = (Base) => class extends Base {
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

  /** One line typed by the user, in place of the prompt. With `options`, a
   *  digit picks one and Enter alone takes the first. null after Esc. */
  readLine(placeholder, options = []) {
    const editor = new LineEditor({ history: [] });
    const show = () => this.renderer.setPrompt(editor.value, editor.cursor, { placeholder });
    this.awaitingApproval = true;
    this.renderer.setBusy(true, 'asking');
    this.renderer.setCompletion?.(null);
    show();
    return new Promise((resolve) => {
      const prev = this.term._listener;
      const done = (answer) => {
        this.awaitingApproval = false;
        this.term._listener = prev;
        this.renderer.setBusy(Boolean(this.running), 'thinking');
        this.refreshPrompt();
        resolve(answer);
      };
      this.term._listener = (ev) => {
        if (this.handleScroll(ev.key)) return undefined;
        const pick = ev.key === 'char' && !editor.value && options[Number(ev.char) - 1];
        if (pick) return done(pick);
        switch (ev.key) {
          case 'enter': {
            const text = editor.value.trim();
            if (text || options.length) return done(text || options[0]);
            return done(null);
          }
          case 'escape': case 'ctrl-c': return done(null);
          case 'char': editor.insert(ev.char); break;
          case 'chars': editor.insert(ev.text); break;
          case 'newline': editor.newline(); break;
          case 'backspace': editor.backspace(); break;
          case 'delete': editor.delete(); break;
          case 'left': editor.moveLeft(); break;
          case 'right': editor.moveRight(); break;
          case 'word-left': editor.moveWordLeft(); break;
          case 'word-right': editor.moveWordRight(); break;
          case 'home': editor.home(); break;
          case 'end': editor.end(); break;
          case 'ctrl-u': editor.killToStart(); break;
          case 'ctrl-k': editor.killLine(); break;
          default: return undefined;
        }
        return show();
      };
    });
  }

  /** The ask_user tool. Returns [text for the model, turn result or null]. */
  async askUser({ question = '', options = [] }) {
    const p = this.palette;
    if (!String(question).trim()) return ['Error: a question is required.', null];
    const list = (Array.isArray(options) ? options : [options]).map(String).filter(Boolean).slice(0, 9);
    this.renderer.append([
      paint('warn', `  ◆ ${question}`, p, { bold: true }),
      ...list.map((o, i) => `    ${paint('accent', String(i + 1), p)} ${paint('fg', o, p)}`),
      paint('dim', list.length ? '  a number, or type your own answer · enter takes 1 · esc stops' : '  type your answer · esc stops', p),
    ]);
    this.notifyUser('Question', question);
    const answer = await this.readLine('your answer', list);
    if (answer === null) {
      this.renderer.appendText(paint('dim', '  (no answer)', p));
      return ['The user dismissed the question. Wait for the next message.', 'done'];
    }
    this.renderer.append([`${paint('accent', '❯', p, { bold: true })} ${answer}`]);
    this.transcriptLog.push({ role: 'assistant', text: `${question}\n${list.join('\n')}` }, { role: 'user', text: answer });
    return [`The user answers: ${answer}`, null];
  }

  /** The present_plan tool: from planning to work with one key. */
  async presentPlan({ plan = '' }) {
    const p = this.palette;
    const text = String(plan).trim();
    if (!text) return ['Error: the plan is empty.', null];
    if (this.policy.mode.name !== 'plan') return ['Plan mode is off already. Carry the plan out.', null];
    this.renderer.append([paint('accent2', '  the plan', p, { bold: true }), ...renderMarkdown(text, p)]);
    this.transcriptLog.push({ role: 'assistant', text });
    this.renderer.append([
      paint('warn', '  Carry it out?', p, { bold: true }),
      ...[
        ['1', 'yes, unattended until it is done (nothing asks; what leaves the project is refused)'],
        ['2', 'yes, asking before shell commands that change something'],
        ['3', 'no, keep planning'],
      ].map(([k, d]) => `    ${paint('accent', k, p)} ${paint('fg', d, p)}`),
      paint('dim', '  or type what should be different', p),
    ]);
    this.notifyUser('Plan ready', this.goal);
    const answer = await this.readLine('1, 2, 3 or a change to the plan', ['1', '2', '3']);
    if (answer === null || answer === '3') return ['The user wants to keep planning. Wait for the next message.', 'done'];
    if (answer === '1') {
      this.policy.setMode('auto');
      await this.startRun({ kind: 'goal', request: `${this.goal}\n\nThe approved plan:\n${text}` });
      if (this.run) this.run.modeBefore = this.cfg.mode && this.cfg.mode !== 'plan' ? this.cfg.mode : 'guarded';
      return ['The user approved the plan. Carry it out now, completely.', null];
    }
    if (answer === '2') {
      this.policy.setMode('guarded');
      this.updateStatus();
      return ['The user approved the plan. Carry it out now; some commands will be confirmed.', null];
    }
    this.transcriptLog.push({ role: 'user', text: answer });
    return [`The user does not approve the plan yet and says: ${answer}\nChange the plan and present it again.`, null];
  }

  /** Shift+Tab: the three everyday modes in turn. This session only. */
  cycleMode() {
    const ring = ['guarded', 'auto', 'plan'];
    const next = ring[(ring.indexOf(this.policy.mode.name) + 1) % ring.length];
    this.policy.setMode(next);
    this.renderer.appendText(paint('dim', `  mode → ${next} — ${this.policy.mode.note}`, this.palette));
    this.updateStatus();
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

  /** Modal confirmation. Keys: y once · a always (only when there is something
   *  safe to remember) · n no · t no, with
   *  words for the model · s skip the rest of this turn. Enter takes the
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

    let keys = defaultYes ? 'Y/n/t' : 'y/N/t';
    if (canAlways && d.folder) keys = defaultYes ? 'Y/a/f/n/t/s' : 'y/a/f/n/t/s';
    else if (canAlways) keys = defaultYes ? 'Y/a/n/t/s' : 'y/a/n/t/s';
    else if (d.folder) keys = defaultYes ? 'Y/f/n/t/s' : 'y/f/n/t/s';
    const line = [
      `${paint(d.required ? 'err' : 'warn', '  ? ', p, { bold: true })} allow ${paint('fg', summary, p)}? ${paint('dim', `[${keys}]`, p)}`,
    ];
    if (why) line.unshift(paint('err', `  ⚠ ${why}${d.required && !canAlways ? ' — nothing remembered' : ''}`, p));
    if (note) line.push(paint('dim', `  ${note}`, p));
    if (canAlways) line.push(paint('dim', `  a → always in this project: ${d.save.join(', ')}`, p));
    if (d.folder) {
      line.push(paint('dim',
        d.saveFolder === null ? `  f → always: writes anywhere in ${d.folder}` : `  f → always: writes in ${d.folder} (config.json)`,
        p));
    }
    if (!canAlways && !d.folder && !note && d.opaque) {
      line.push(paint('dim', '  (nothing remembered: this command cannot be summarised as a pattern)', p));
    }

    line.push(paint('dim', '  t → no, and tell it what to do instead · ctrl+a → accept this and everything after it', p));
    if (name === 'edit') line.unshift(...changePreview(args, p));
    if (name === 'write') line.unshift(...changePreview({ new_string: args.content }, p).slice(1));
    this.notifyUser('Approval needed', summary);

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
        if (ch === 't' || ch === 'T') {
          this.term._listener = prev;
          this.readLine('what should it do instead?').then((text) => {
            this.declineNote = text || '';
            if (text) this.transcriptLog.push({ role: 'user', text });
            this.awaitingApproval = true; // readLine has closed its own question
            done(false);
          });
          return undefined;
        }
        if (ev.key === 'enter') return done(defaultYes); // blank line = default
        if (ev.key === 'escape' || ev.key === 'ctrl-c') return done(false);
      };
    });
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
      this.grants._save(); // keeps the open folders in the same file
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
    for (const g of this.grants.rules(this.cwd)) {
      lines.push(`    ${paint('accent2', 'allow'.padEnd(5), p)} ${paint('fg', `${g.action} ${g.resource}`, p)}${g.project ? '' : paint('dim', '  every project', p)}`);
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
};
