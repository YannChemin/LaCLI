// ---------------------------------------------------------------------------
// TODO.md: the file format, and the text that drives a TODO run.
//
// During a run there is no step limit. The model has to say, with the
// task_status tool, when an item is done or when a human must choose; a reply
// without that signal does not end the run. LaCLI writes the signals into the
// file, so progress survives compaction, a crash or a change of model.
// ---------------------------------------------------------------------------

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** The format, as the model and the user both read it. */
export const TODO_FORMAT = `TODO.md format:

# TODO

## Section title (optional; free text may follow)

- [ ] T1: Short imperative title
  - Goal: the result wanted, in one or two sentences
  - Done when: a check that can be run or observed
  - Where: files or folders concerned (optional)
  - After: T4, T5 (optional; items that must be done first)

States: [ ] open, [~] in progress, [x] done, [?] waiting for a human decision, [-] dropped.
Every item has a unique number (T1, T2, ...) that is never reused. New items take the next free number.
Each field is one line, indented two spaces. Goal and "Done when" are required on open items.
Done items get "- Result: ...". Items in state [?] have "- Question: ..." and "- Options: A) ... B) ...";
the human answers with "- Decision: ...". Split work that needs more than one check into several items.`;

export const TODO_TEMPLATE = `# TODO

- [ ] T1: Short imperative title
  - Goal: the result wanted, in one or two sentences
  - Done when: a check that can be run or observed
`;

export const CONVERT_REQUEST = `Convert the file to the TODO.md format. Change its form only:
- Keep every item, detail, number and note, in the words of the file. Text that is not an item stays as free text in its section.
- What is done stays done. Give every item a number, and turn nested checkboxes into items of their own.
- Take Goal and "Done when" from the text. Where the file gives no check, write "Done when: to be defined".
- For a long file, work through it in parts with the edit tool instead of writing it in one go.
- Do not start on the items themselves, and touch no other file.
Call task_status with finished at the end: LaCLI then checks the format and that no text was lost.`;

/** Offered only during a TODO run; handled by App.taskStatus. */
export const TASK_STATUS_DEF = {
  name: 'task_status',
  description: 'Report progress of the TODO run to LaCLI. This is the only way to end a step or to stop for the user.',
  parameters: {
    type: 'object',
    properties: {
      status: {
        type: 'string',
        enum: ['started', 'step_done', 'needs_decision', 'waiting_for_job', 'finished'],
        description: 'started: you begin an item. step_done: an item is complete and checked. '
          + 'needs_decision: a design choice only the user can make blocks the work. '
          + 'waiting_for_job: nothing useful can be done until a background job ends. '
          + 'finished: everything the user asked for is done.',
      },
      item: { type: 'string', description: 'Item number, e.g. T3' },
      summary: { type: 'string', description: 'What was done and how it was checked (step_done, finished)' },
      question: { type: 'string', description: 'The choice to make, understandable on its own (needs_decision)' },
      options: { type: 'array', items: { type: 'string' }, description: 'The possible answers with their consequences, your recommendation first (needs_decision)' },
    },
    required: ['status'],
  },
};

export function runInstructions(todo) {
  return `A TODO run is active on ${todo.file}. The user's request: ${todo.request.slice(0, 2000)}
Work without stopping: there is no step limit, and the user is not watching.
- Take the items the request covers, one at a time, in file order, respecting "After". Read the file first.
- Check each item against its "Done when" before calling it done. Then call task_status with step_done, the item and a summary. LaCLI updates the item in the file.
- Decide ordinary implementation details yourself and mention them in the summary. Call task_status with needs_decision only for a choice that changes the design, the scope or the results, or that cannot be undone, and that neither the file nor the code answers.
- If something fails, try to fix it. Never mark an item done that is not.
- When everything the request covers is done, call task_status with finished. If the request was only a question or an edit of the file, do that and call finished. Do not go beyond the request.
- A reply without a tool call does not end the run.`;
}

/** The TODO.md of a folder, or null. */
export function findTodo(dir) {
  const file = join(dir, 'TODO.md');
  return existsSync(file) ? file : null;
}

/** Path of the TODO.md a message talks about, when that file exists. */
export function todoFileIn(text, cwd) {
  const m = /(?:^|[\s"'`(])((?:[^\s"'`()]*\/)?)todo\.md(?![\w/])/i.exec(String(text || ''));
  return m && findTodo(resolve(cwd, m[1].replace(/^~(?=\/)/, homedir())));
}

export const mentionsTodo = (text) => /(?:^|[^\w])todo\.md(?![\w/])/i.test(String(text || ''));

const ITEM = /^- \[([ ~x?-])\] (T\d+): (.+)$/;
const FIELD = /^ {2}- ([A-Z][A-Za-z ]*): (.*)$/;
const ANY_CHECKBOX = /^\s*(?:[-*+]|\d+[.)])\s+\[.?\]/;
const STATES = { ' ': 'open', '~': 'active', x: 'done', '?': 'decision', '-': 'dropped' };
const MARK = { open: ' ', active: '~', done: 'x', decision: '?', dropped: '-' };

/** Items with their line range; `end` is the line after the last one. `stray`
 *  lists the lines with a checkbox that is not an item. */
export function parseTodo(text) {
  const lines = String(text).split(/\r?\n/);
  const items = [];
  items.stray = [];
  let fence = false;
  let current = null;
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = !fence && ITEM.exec(line);
    if (m) {
      current = { id: m[2], title: m[3], state: STATES[m[1]], line: i, end: i + 1, fields: {} };
      items.push(current);
      return;
    }
    if (!fence && ANY_CHECKBOX.test(line)) items.stray.push(i);
    if (!current || !line.trim()) return;
    if (!line.startsWith(' ')) { current = null; return; } // a heading or free text ends the item
    current.end = i + 1;
    const f = !fence && FIELD.exec(line);
    if (f) current.fields[f[1]] = { value: f[2], line: i };
  });
  for (const it of items) it.text = lines.slice(it.line, it.end).join('\n');
  return items;
}

export function readTodo(file) {
  try { return parseTodo(readFileSync(file, 'utf8')); } catch { return parseTodo(''); }
}

/** Done and total, dropped items left out. */
export function progress(items) {
  const live = items.filter((i) => i.state !== 'dropped');
  return { done: live.filter((i) => i.state === 'done').length, total: live.length };
}

const afterOf = (item) => item.fields.After?.value.match(/T\d+/g) || [];

/** The item to work on: one already begun, else the first whose way is clear.
 *  An item waiting for a decision counts again once "Decision:" is filled in. */
export function nextItem(items) {
  const settled = new Set(items.filter((i) => i.state === 'done' || i.state === 'dropped').map((i) => i.id));
  const ready = (i) => i.state === 'open' || (i.state === 'decision' && i.fields.Decision?.value.trim());
  return items.find((i) => i.state === 'active')
    || items.find((i) => ready(i) && afterOf(i).every((id) => settled.has(id))) || null;
}

/** What keeps a file from following the format. Empty when it does. */
export function checkTodo(text) {
  if (!String(text).trim()) return [];
  const items = parseTodo(text);
  const out = items.stray.map((i) => `line ${i + 1}: a checkbox that is not "- [ ] T<number>: title" at the start of the line`);
  if (!items.length && !out.length) return ['no items: nothing starts with "- [ ] T1: ..."'];
  const seen = new Set();
  const ids = new Set(items.map((i) => i.id));
  for (const it of items) {
    const name = `line ${it.line + 1} (${it.id})`;
    if (seen.has(it.id)) out.push(`${name}: number used twice`);
    seen.add(it.id);
    if (it.state === 'open' || it.state === 'active') {
      for (const f of ['Goal', 'Done when']) if (!it.fields[f]?.value.trim()) out.push(`${name}: no "${f}"`);
    }
    if (it.state === 'decision' && !it.fields.Question) out.push(`${name}: no "Question"`);
    for (const id of afterOf(it)) if (!ids.has(id)) out.push(`${name}: After names ${id}, which does not exist`);
  }
  return out;
}

const words = (s) => s.toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu) || [];

/** Lines of the old text whose words mostly do not appear in the new one: what
 *  a conversion has probably dropped. */
export function lostLines(before, after) {
  const kept = new Set(words(after));
  return before.split(/\r?\n/).filter((line) => {
    const w = words(line);
    return w.length && w.filter((x) => !kept.has(x)).length > w.length / 2;
  });
}

/** Set the state of one numbered item and its fields, touching nothing else.
 *  Returns false when the number is not in the file. */
export function markItem(file, id, state, fields = {}) {
  const text = readFileSync(file, 'utf8');
  const item = parseTodo(text).find((i) => i.id === id);
  if (!item) return false;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  lines[item.line] = lines[item.line].replace(/\[.\]/, `[${MARK[state]}]`);
  const added = [];
  for (const [name, value] of Object.entries(fields)) {
    if (!value) continue;
    const line = `  - ${name}: ${String(value).replace(/\s+/g, ' ').trim()}`;
    if (item.fields[name]) lines[item.fields[name].line] = line;
    else added.push(line);
  }
  lines.splice(item.end, 0, ...added);
  writeFileSync(file, lines.join(eol), 'utf8');
  return true;
}
