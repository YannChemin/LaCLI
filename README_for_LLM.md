# README_for_LLM.md

Guide for LLM coding agents working on this repository. Read this before
making changes. It describes the architecture, the data flow, the invariants
that are easy to break, and how to verify changes.

## What this project is

LaCLI is a zero-dependency terminal coding agent in the spirit of Claude
Code / Mistral Vibe: it opens straight to a prompt (no banner), talks to an
OpenAI-compatible or Anthropic API, executes tools (read/write/edit/bash/
glob/grep, plus background jobs and MCP) in a confirm-then-run loop, and adapts live to the GNOME dark/
light theme.

Hard constraints (do not violate without being asked):

- **Zero dependencies.** No npm packages, no build step, no transpiler.
  Only Node built-ins (`node:fs`, `node:readline`, `node:test`, …). ES
  modules (`"type": "module"`), Node >= 18.
- **Zen minimalism.** Keep the UI sparse; resist adding features, banners,
  or verbosity. The status line is one line. Commands are few on purpose.
- **License:** Unlicense.

## Layout

```
bin/lacli.js          entry shim; resolves src/app.js (repo or /usr/lib/lacli)
src/app.js            App class: wiring, key dispatch, onSubmit, sessions
                      (~/.local/share/lacli/sessions/). The rest of App is in
                      class mixins, `(Base) => class extends Base`:
src/agent.js            system prompt, agentLoop, turn() and its steps (request, afterFailure,
                        afterRefusal, askForRest), retries, job notices
src/toolcalls.js        what happens with each tool call: ownTool (signals, questions),
                        mayRun (rules, `before` hooks, approval, repeats), execute or
                        finishHelper, and the answer to the model
src/runs.js             unattended runs: /goal, /todo, check command, review
src/compaction.js       window discovery, pruning, handover summaries
src/approvals.js        approval modal, ask_user, present_plan, modes, /writes
src/panels.js           help, model, provider, theme, copy, undo and the like
src/cli.js            parseArgs, startApp
src/headless.js       lacli -p: PlainRenderer and exit status
src/risk.js           shell reader and riskOf(): what `auto` must ask about
src/explore.js        the `explore` tool: a helper with its own messages, loop and retries.
                      refusal() is its gate: a fixed tool list and inferredAllow() first, which
                      no rule can open, then plan mode with the user's rules. Keep both
src/hooks.js          the user's commands before/after a tool call and when done. Only
                      from the user's config, never from a project. `before` fails closed.
                      `after` runs before undo.written(), so /undo covers formatters
src/undo.js           /undo and /redo. Per file the state before and after the agent's changes,
                      as git blob id and mode. What no longer looks as the agent left it is
                      never written or removed
src/snapshot.js       before/after of bash and mcp_call in a private git store per session
                      (capture, diff, read). It must never write to the project's repository,
                      and a failure turns it off but never stops the command
src/check.js          errors in a file right after write or edit changed it. Parses only:
                      it runs without approval, so never add a check that executes code
src/instructions.js   AGENTS.md / CLAUDE.md into the system prompt; folderNotes() adds those of
                      subfolders to the tool result that first uses them. No state: what was
                      given is found in the messages by its `[Instructions for work in` line
src/terminal.js       Terminal (raw-mode tty wrapper, escape-sequence decoder,
                      alt screen) + LineEditor (buffer, cursor, history,
                      word-wise completion)
src/renderer.js       full-screen redraw engine: transcript, wrapped prompt,
                      completion popup, streaming text, status line
src/context.js        context accounting: token estimate, per-model window table,
                      overflow-error parsing, compact threshold
src/paths.js          the only place that says what a path means: `~` and $HOME, links, inside or
                      outside a folder. Never resolve a path of the model in another way:
                      the approval must be about the same file as the tool
src/theme.js          palettes (dark/light), truecolor SGR helpers
                      (paint/fg/bg), GNOME theme detection + live watch via
                      `gsettings monitor`
src/config.js         Config (user config ~/.config/lacli/config.json, env
                      overrides) + PROVIDERS registry (ollama, openai,
                      anthropic, mistral, custom); private endpoints merge
                      in from config "providers"
src/llm.js            chatStream(): SSE streaming for openai/ollama/anthropic,
                      non-streaming fallback, tool-call accumulation,
                      LLMError
src/tools.js          TOOL_DEFS (JSON schemas) + runTool() implementing
                      read/write/edit/bash/glob/grep with size caps, job_output/
                      job_wait/job_kill, and the mcp_* bridge
src/todo.js           TODO.md format, parser and writer, TODO run instructions
src/jobs.js           JobManager: every shell command, background jobs, log
                      files, MetaMonitor slots
src/mcp.js            MCP client (stdio servers)
src/resume.js         session discovery across agents
src/clipboard.js      system clipboard
src/commands.js       slash-command registry (buildCommands) + completions
                      (slashCompleter + bashCompleter over the read-only greenlist)
src/approval.js       read-only bash classifier + READONLY_COMMANDS greenlist
src/policy.js         approval engine: modes, {action,resource,effect} rules,
                      remembered grants, risk floor, decision pipeline (Policy.decide)
test/core.test.js     unit tests (node:test, zero deps) — run with `npm test`
test/jobs.test.js     jobs, wake-ups and turn endings, against a scripted fake
                      model server
test/goal.test.js     risk, goals, questions, plans, context, undo, headless
test/providers.test.js  caching, thinking, limits and refused fields per provider
test/edit.test.js     replaceOnce (line endings, literal text) and the checks
test/undo.test.js     snapshots, /undo and /redo on real folders
test/explore.test.js  the helper: what it may do, endings, side by side, Esc
test/notes.test.js   notes of subfolders
test/hooks.test.js   hooks: the setting, matching, refusing, formatters, done
test/fake.js          the scripted model server and an App without a screen
scripts/cache-test.mjs  by hand only: measures whether a provider's prompt cache works
test/smoke.py         end-to-end pty test: spawns the TUI in a real pseudo
                      terminal, types, checks the captured screen
scripts/build-deb.sh  builds dist/lacli_<ver>_all.deb with plain dpkg-deb
debian/               debhelper source packaging (dpkg-buildpackage route)
```

## Control flow (the important path)

1. `bin/lacli.js` → `startApp(argv)` in `src/cli.js`.
2. `App.start()` enters the alt screen, installs the key listener, starts
   the GNOME theme watcher, then awaits `App.loadSession()` when
   `-c`/`--continue`/`-r`/`--resume` (or `config.autoResume`) is set.
3. Every keystroke: `Terminal._dispatch` decodes bytes into key events
   (`{key:'char',char}`, `{key:'enter'}`, `{key:'up'}`, …) → `App.onKey` →
   `LineEditor` mutates → `App.refreshPrompt()` → `Renderer.setPrompt`.
4. On Enter: `/…` (or a colon verb `EX_COMMANDS` maps, e.g. `:q`, `:w file`)
   → `runCommand`; otherwise the text is appended to the
   transcript and `this.messages`, then `agentLoop()` runs up to `cfg.maxSteps` (50, unlimited in a run) turns:
   `turn()` streams one completion (offering only the tools the active mode
   has not denied); if it contains tool calls, each goes through
   `Policy.decide` → `allow` runs, `ask` opens the modal, `deny` is refused
   without asking — then `runTool`, output pushed back as a `role:'tool'`
   message, next turn continues.
5. `Renderer.draw()` is called after *every* state change. It repaints the
   whole transcript viewport (one `moveTo` + `clearLine` + write per row),
   then places streamed text, busy line, completion popup, separator,
   wrapped prompt, and status line, and finally parks the hardware cursor
   on the prompt's edit position.

## Renderer invariants (break these = visual corruption)

The renderer uses **absolute positioning** (`moveTo(row,col)`) for
everything. These are the traps that have already bitten once:

- **Never recompute layout positions after drawing.** `draw()` records
  `promptStart` where the prompt block is actually placed and uses it for
  the caret. The old code recomputed the row after the clear-below loop and
  put the caret at the screen bottom while the text sat at the top.
- **Every drawn row must be cleared just before it is written** (`moveTo` +
  `clearLine` + `write`), so shrink, scroll and stream changes never leave
  stale rows behind.
- **Any line longer than `width` must be wrapped or hard-split, and sanitized
  first.** A line wider than the terminal wraps past the last row on real
  terminals and scrolls the screen, desyncing all absolute cursor math (the
  prompt then appears at the top). `sanitizeLine()` expands tabs to 8-column
  stops, drops `\r`/control chars and any non-SGR escape (raw `cat`/`sed`
  output can contain cursor-move/erase sequences); `wrapAnsi()` word-wraps,
  `hardSplit()` splits mid-token while carrying SGR state onto continuation
  lines. `place()` applies `hardSplit(sanitizeLine(line), width)[0]` as a
  final guard. `visibleWidth()` sanitizes before measuring width.
- **Tool output is a collapsible block.** `Renderer.blocks` holds
  `{type:'raw'}` and `{type:'tool', summary, output, expanded}` entries;
  `_rebuild()` flattens them into `this.lines`, replacing a rolled-up tool
  output with a single dim hint line. `setDetails()`, `toggleDetails()`
  (`ctrl+t` / `/details`) and `toggleLastTool()` (`/details last`) rebuild
  that view without losing the captured output.
- **SGR carry-over:** `paint()` always closes with `RESET` (`\x1b[0m`).
  `hardSplit` tracks the active SGR sequences since the last reset and
  re-emits them on continuation chunks. If you add a style primitive that
  does *not* close with RESET, update the carry-over logic.
- **Wide chars:** `visibleWidth()` counts East-Asian wide chars as 2. Any
  new width math must go through it, never `str.length`.
- **Streaming tail is not transcript.** `beginStream/streamChunk/endStream`
  keep the live text in `_streamBuf`; `draw()` renders it as its own block
  below the transcript (re-placed from scratch each draw, clear-below loop
  erases stale rows) and `endStream()` commits it to `this.lines` exactly
  once. Never push stream text into `this.lines` during streaming and never
  `appendText` it twice — the old tail-in-transcript design left stale
  snapshot rows (incremental `_drawn` skipped shortened tails) and then
  duplicated the whole answer at commit. Regression test: "streaming shows
  each line exactly once" in `test/core.test.js`.
- **Caret mapping for wrapped prompts:** `_renderPrompt` returns an array of
  lines and stores `_promptCursorRow` (index within the block) +
  `_promptCursorCol`. `draw()` adds the row to `promptStart`.

## Terminal decoder

`Terminal._dispatch` handles raw bytes: UTF-8-aware printable runs, control
keys, and escape sequences. The CSI scanner **must include the final byte**
(0x40–0x7e) in the sequence string — the key maps key off final bytes
(`'C'` → right, `'3~'` → delete, `'1;5C'` → word-right). An earlier version
sliced up to (not including) the final byte and silently swallowed every
arrow/Home/End/Delete. Known variants handled: CSI `A–F`, `H`, `Z`, `1~`–
`8~`, `1;5C/D`; SS3 `P–S`, `H`, `F`. Unknown sequences are swallowed.

If you add key support, add the byte pattern to `_dispatch` *and* a test in
`test/core.test.js` (see the "CSI sequences decode to keys" test, which
feeds `t._dispatch` directly — no pty needed).

## Config & providers

- User config: `~/.config/lacli/config.json` (JSON: `provider`, `model`,
  `zen`, `mode`, `writes`, `mcpServers`, `permissions`, `autoApprove` (legacy → `auto`),
  `maxSteps`, `stallSeconds`, `jobWakeLimit`, `jobCheckins`,
  `jobCheckinMinutes`, `autoResume`, `details`, `autoCompact`, `compactAt`, `contextWindow`,
  `providers`). Env overrides: `LACLI_*` (see `config.js`); `LACLI_DETAILS=1`
  starts with tool output expanded, `LACLI_MODE` picks an approval mode and
  `LACLI_CONTEXT_WINDOW` forces a window size. Remembered approvals live in
  the sibling `permissions.json` (`config.js` exports `PERMISSIONS_PATH`),
  written atomically by `Grants`/`grantsStore` in `src/policy.js` and never
  reset when the file cannot be parsed.
- Approval decision order (`App.confirmTool` → `Policy.decide` in
  `src/policy.js`): the risk floor first (a hit is `required`, only `plan`
  turns it into a denial, only `yolo` waives it and records it in
  `policy.lastWaived`), then rules authored in config, then grants the human
  answered `a` to, then the inferred read-only classifier
  (`isReadOnlyBash` in `src/approval.js`, which still decides the `guarded`
  default), then the mode's own default. No rule matches ⇒ `ask` (goose's
  fail-closed). `cmdApprove` and `cmdMode` both go through `setMode` so the
  status line and config never disagree. Ctrl+A (`acceptAll` /
  `toggleAcceptAll`) is the exception: it sets `yolo` on the policy only, never
  in the config. Modals replace `term._listener`, so `onKey` does not run while
  one is open; each modal handles `ctrl-a` itself. A rule denying a whole tool makes
  `visibleTools()` hide it from the request.
- Runs (`src/runs.js`): `this.run` is a TODO run or a goal, `{kind, file, request,
  check, waiting, idle, rounds, stalls, worked, refused, unattended}`. While it is set
  there is no step limit and no `jobWakeLimit`, `requestFrame()` adds `runNote()` to
  the system prompt and `task_status` to the tools (and takes `ask_user` away).
  `task_status` bypasses the policy because it is a signal, but writes TODO.md only if
  an `edit` of it is not denied. `turn()` returns `'decision'` to stop for the user.
  - Unattended: `goUnattended()` sets `policy.unattended`, which turns every `ask` into
    a denial with its reason, and puts `guarded`/`ask` on `auto` after one question;
    `attend()` undoes both. Denied calls are collected in `run.refused`.
  - End: `finished` (or, for a goal, any reply without a signal) goes to `review()`,
    called after all tool calls are answered: first the check command, then
    `askQuietly(REVIEW)`, whose JSON verdict is done, continue, blocked or wait.
    Nothing but these two ends a run as done. `sendBack()` counts rounds and stalls;
    `MAX_STALLS`, `maxRounds` and `MAX_IDLE_REPLIES` are the guards against an endless loop.
  - Pause: `pauseRun`/`endRun` keep it in `this.pausedRun`, saved with the session;
    "continue" resumes it. A run never restarts without the user.
  - The TODO.md format is defined once, in `TODO_FORMAT` (`src/todo.js`); change
    `parseTodo`, `checkTodo` and the README with it.
- TODO.md conversion (`App.convertTodo`, from `start()`, `onSubmit` and `/todo
  convert`): the parser is strict on purpose, do not teach it other formats. Any
  other file is converted by the model first, in a separate message list
  (`this.converting` is set meanwhile, and keeps notices and typed lines out).
  `checkConversion` judges the file, not the model's word: `checkTodo` must be
  empty and `lostLines` small, or the original is restored and the file is used
  'as-is', without a run. Hashes of texts that failed are in
  `~/.local/share/lacli/todo-backups/failed`.
- Background jobs (`src/jobs.js` + `App.onJobEnd/wakeIfIdle/deliverNotices`):
  every `bash` call is a `JobManager` job in its own process group, logging to
  `~/.local/share/lacli/jobs/<session>/job-N.log`. It gets a number only when it
  goes to the background. `onEnd` queues a notice; `wakeIfIdle` starts
  `agentLoop` when nothing else runs, and `deliverNotices` adds the text before
  the next request through `addNote`, which never creates a role order that
  strict chat templates refuse. `job.reported` stops the same result from being
  told twice, `jobEpoch` cuts off jobs from before `/clear` or `/resume`,
  `wakePaused` (Esc) and `jobWakeLimit` hold wake-ups back.
- **Job check-in: active in unattended runs, otherwise disabled.** `App.onJobQuiet`
  wakes the agent once for a job that has printed nothing for `jobCheckinMinutes`.
  Enable it everywhere with
  `/jobs checkin on`, `"jobCheckins": true` or `LACLI_JOB_CHECKINS=1` when jobs
  hang without anyone noticing.
- Endings: `chatStream` yields `{type:'stop', reason}` and throws a `retryable`
  `LLMError` after `cfg.stallMs` of silence; `turn()` follows up truncated or
  empty replies at most `MAX_NUDGES` times in a row. `retryPause()` waits and retries
  failed requests: 4 times, in a run 12 times, with doubling pauses and `Retry-After`.
- Requests (`src/llm.js`): `open()` sends a body made by `build(skip, used)`. Fields that
  only improve a request are named in `OPTIONAL`; when a 400 or 422 names one, it is
  dropped for that endpoint and model and the request is sent again (`refused` event).
  Add new optional fields there, with the wording of real servers.
  - `message.native` is what one model wants back with its own reply: for Claude the
    content blocks as received plus `key`, a fingerprint of model, system prompt, tools
    and all earlier messages; for others the reasoning field. `claudeRequest` replays the
    blocks only if the fingerprint still matches, because newer models answer 400 to
    thinking whose history was edited. `native` never leaves LaCLI as such.
  - Cache: the start of the prompt must be identical from request to request. Do not put
    anything that changes per step into the system prompt or the tools; `requestFrame()`
    may change only with the mode, a run, or `todoSeen`.
  - `test/providers.test.js` has a strict fake Claude that signs and checks histories.
- Context window (`src/context.js`, `src/compaction.js`): before a request `makeRoom()`
  checks `contextUsed()` against `compactCeiling()`. First `pruneToolOutput` empties old
  tool results, then `compact()` has the model write a handover (structure in
  `summaryRequest`; asked within the conversation so that the server's cache is used,
  as a digest if that fails). `replaceOld` adds the user's messages verbatim and keeps
  roles alternating. A failed summary removes nothing, except with `overflow: true`,
  after the server has refused the prompt. An unknown window is 0 and never triggers
  anything: do not go back to guessing a small one, it made long sessions summarize
  constantly. `learnWindow` stores what a server states in `windows.json`.
- `auto` (`src/risk.js`): its rules ask for bash/write/edit, then `Policy.decide` lets
  the call run unless `riskIn()` names a reason. `riskOf` reads the command with
  `readShell` (quotes, substitutions, here-documents, variables, loops, `cd`) and has
  to answer with a reason whenever it cannot read one. An `ask` written in the config
  (`byUser`) is never settled by it. Paths are compared with `realPath`, so that a
  link out of the project is outside. Grants carry `project`; those without hold
  everywhere but never settle a risk.
- Approval policy (`App.confirmTool` + `src/approval.js`): `read`/`glob`/`grep`,
  all clearly read-only `bash` (git reads, file/system/data queries, safe
  inline scripts), and `write`/`edit` inside launch cwd are auto-approved;
  mutating commands, unknown programs and project scripts prompt, except in `auto`
  (see above) and `yolo`.
  `src/approval.js` exports `READONLY_COMMANDS` — the ≈200-entry Debian
  read-only greenlist (name + one-line description) that `isReadOnlyBash`
  auto-approves and that drives prompt completion. Per-command guards keep
  read verbs allowed and write verbs prompting (`tar -t` vs `tar -c`,
  `docker ps` vs `docker rm`, `dpkg -l` vs `dpkg -i`, `gh pr list` vs
  `gh pr merge`, `psql -c SELECT` vs `DROP`, `ip link show` vs `set`, …).
  Ambiguous short flags are no longer blanket-blocked: `grep -o/-w`,
  `find -o`, `wc -w`, `ping -w`, `curl -w` are read-only; the write meanings
  of `-o` are caught by the `curl`/`sort` guards.
- Prompt completion (`src/commands.js`): `slashCompleter` (existing) plus
  `bashCompleter` — completes the greenlisted read-only tools at the first
  word (≥2-char prefix, exact match suppressed to avoid natural-language
  noise) and read `git` subcommands at the second word. Items carry
  `matchStart`/`matchEnd` so `LineEditor.acceptCompletion` replaces just the
  token; `App.complete` tries slash first, then bash. `tab` inserts when a
  single candidate remains, otherwise cycles the highlight.
- Ex commands (`src/commands.js`): `exToSlash(text, names)` rewrites a leading
  `:word` to `/word` *before* dispatch, so the registry stays the only source of
  truth. `EX_COMMANDS` maps the vim spellings (`q/qa/qall/q!/wq/x/exit/stop` →
  `quit`, `w/write` → `save`, `h/man` → `help`); anything else is looked up in
  the command-name set, and an unknown word returns `null` so the line goes to
  the model as text (`:echo 1:2` is not a command). `EX_WRITES` + `exWrites()`
  mark the verbs whose name promises a write (`wq/wq!/x/xit`): `App.onSubmit`
  calls `cmdSave()` before `runCommand`, while plain `:q` discards as it looks.
  `slashCompleter` folds `:` to `/` so `:q<Tab>` shows the same list as `/q<Tab>`.
- `PROVIDERS` registry in `src/config.js`: each entry has `kind`
  (`'openai' | 'anthropic'`), `baseURL`, `apiKeyEnv` (list), optional
  `apiKeyFile` (list of `~`-expanded paths, used as fallback), `models`
  (static fallback list), `defaultModel`.
- Registered providers: `ollama` (default, `http://localhost:11434/v1`),
  `openai`, `anthropic`, `mistral`, `custom` (env-driven OpenAI-compatible).
- **Private endpoints stay out of the repo.** Users (and this machine's
  install) declare their own providers under the `"providers"` key of
  `~/.config/lacli/config.json`; `allProviders(file)` merges them into the
  built-in registry at `Config` construction. `Config.providers` (merged
  map) is what `/provider` lists — never iterate the raw `PROVIDERS`
  export in app code. Do not add personal/corporate provider entries
  (e.g. a private endpoint) to `src/config.js`; the .deb is published as-is.
- To add a built-in provider: add an entry to `PROVIDERS`. Model listing:
  `Config.listModels(pid)` hits `<baseURL>/models` for openai-kind
  providers with an empty static list (live auto-detection, e.g. ollama)
  and falls back to nothing on failure; `Config.listAllModels()` merges
  every provider's models in parallel, each tagged with its provider —
  that is what `/model` shows (grouped, auto-detected providers marked).
  `/model <id>` resolves the id across the whole catalog and switches
  provider when the model belongs to another one; unknown ids are only
  accepted for dynamically-discovered providers. Adding a manual provider
  must never hide auto-detected local ones — keep it that way.
- Wire format: `chatStream()` in `src/llm.js` sends
  `{messages, stream:true, stream_options:{include_usage:true}, tools}` for
  openai-kind. Verified working against OpenAI-compatible gateways
  (reasoning models emit `delta.reasoning` chunks which are ignored;
  `delta.content` is used).
- Error path: `readError()` trims the body before slicing — a trailing `\n`
  in a provider error body creates a stray blank transcript line.

## Agent loop specifics

- `SYSTEM_PROMPT` is prepended on **every** request (`turn()`), not stored
  in `this.messages`. `this.messages` holds only user/assistant/tool turns.
- Tool results: content is capped at 20 000 chars (long command output keeps its
  start and its end, and the log file stays available);
  transcript display at 600 chars (`toolcalls.js` truncates the *shown* copy,
  the full output goes back to the model). Displayed output is rolled up by
  default (`appendTool`), with `/details` / `ctrl+t` to expand.
- Busy indicator: `setBusy(true, 'thinking')` for the agent loop;
  `confirmTool()` switches it to `setBusy(true, 'asking')` while waiting on
  the `y/a/f/n/t/s` approval listener and restores `'thinking'` on the answer.
- Key routing: while `awaitingApproval` the approval listener replaces
  `App.onKey` and owns every key, `ctrl-a` included (test key handling through
  `Terminal._dispatch`, not by calling `onKey`; `refreshPrompt()` shows a read-only
  "waiting for approval" prompt, and the editor draft is restored on the
  answer). While `running`, all editing keys go to `LineEditor` as usual;
  only `enter` diverts (pushes the line to `queuedInputs`; `deliverQueued()` hands text
  to the next step, commands wait for `agentLoop()`'s `finally`) and `escape`/`ctrl-c` abort.
- Sessions auto-save after every turn to
  `~/.local/share/lacli/sessions/<uuid>.json`. `src/resume.js` implements
  cross-agent discovery for LaCLI JSON sessions, OpenCode SQLite
  (`session_v2`/`session_message`/`session_part`), Claude Code JSONL,
  Vibe unified session chunks, Goose SQLite/exports and Aider chat history;
  `-c`/`--continue`/`-r`/`--resume` pick the freshest candidate relevant to
  `cwd` (with relevance as tie-breaker), normalize it to bounded
  `{role,content}` messages, replay its tail and continue in a new LaCLI
  session. `/sessions` lists candidates, `/resume <source|id>` picks one.
- Interrupt: Esc or Ctrl-C during a run aborts via `AbortController`; the
  partial assistant turn is not pushed into history (only the "interrupted"
  note is displayed). A foreground command is killed with its process group;
  background jobs keep running, but do not wake the agent until the user writes.
- Quitting leaves background jobs running: `stop()` prints how to stop them and
  notes them in the session.

## Testing

```sh
npm test                 # node --test (all unit tests, about 10 s)
node --test test/core.test.js   # single file
timeout 60 python3 test/smoke.py  # pty end-to-end; checks screen content
```

Notes:

- `node --test test/` (directory argument) is broken on Node 22; use the
  bare `npm test` form.
- `test/core.test.js` uses a `MockTerm` that replays renderer ops onto a
  character grid — extend it when adding renderer behavior, and pin
  geometry (caret row/col, line content) not just "no crash".
- `test/smoke.py` spawns the app in a pty with an isolated
  `XDG_CONFIG_HOME` and no model server; it checks content, not geometry. Every
  run writes `test/smoke-raw.txt`.
- The smoke config lists the repository under `"writes"`: without it, the
  startup question about the launch folder swallows the first keys typed.
- Live manual verification uses tmux:

```sh
tmux new-session -d -s t -x 100 -y 30
tmux send-keys -t t "node bin/lacli.js" Enter
tmux send-keys -t t -l "text"
tmux capture-pane -p -t t
tmux display-message -p -t t "row=#{cursor_y} col=#{cursor_x}"  # 0-based
tmux display-message -p -t t "#{history_size}"                  # must stay 0
```

  The `history_size` check catches accidental scrolling (a TUI that
  scrollbacks has desynced absolute positioning).

## Building & packaging

```sh
./scripts/build-deb.sh          # → dist/lacli_<version>_all.deb (dpkg-deb only)
./scripts/build-deb.sh 0.2.0    # version override (package.json stays)
dpkg-buildpackage -us -uc -b    # debhelper route (needs debhelper, fakeroot)
```

- `scripts/build-deb.sh` is the everyday path: stages `src/` +
  `bin/lacli.js` into `/usr/lib/lacli` + `/usr/bin/lacli`, no extra tooling.
  It reads the version from `package.json` **only** — the debhelper
  `debian/changelog` is independent. A release changes the version in four
  places: `package.json`, `debian/changelog`, `clientInfo` in `src/mcp.js` and
  the `dpkg -i` line in `README.md`.
- Installed layout: sources live at `/usr/lib/lacli/src/`, binary at
  `/usr/bin/lacli`; `bin/lacli.js` resolves the entry from either layout.

## Conventions

- Single quotes, 2-space indent, semicolons, ESM. Section banner comments
  (`// --- name ---`) separate areas of a file.
- Error messages shown to the user go through `renderer.appendText(paint(...))`
  with palette roles (`err`, `warn`, `dim`, `accent`), never bare strings.
- Each file starts with a banner that says what it is for, then the imports: node's
  own, a blank line, ours, both sorted by file.
- Comments explain *why*, not *what*; the codebase favors short dense
  functions over abstractions.
- Keep additions consistent with the zen ethos: fewer files, fewer options,
  no config knobs unless they earn their place.