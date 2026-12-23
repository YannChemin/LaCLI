# README_for_LLM.md

Guide for LLM coding agents working on this repository. Read this before
making changes. It describes the architecture, the data flow, the invariants
that are easy to break, and how to verify changes.

## What this project is

LaCLI is a zero-dependency terminal coding agent in the spirit of Claude
Code / Mistral Vibe: it opens straight to a prompt (no banner), talks to an
OpenAI-compatible or Anthropic API, executes tools (read/write/edit/bash/
glob/grep) in a confirm-then-run loop, and adapts live to the GNOME dark/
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
src/app.js            App class: key dispatch, agent loop, slash commands,
                      session persistence (~/.local/share/lacli/sessions/)
src/terminal.js       Terminal (raw-mode tty wrapper, escape-sequence decoder,
                      alt screen) + LineEditor (buffer, cursor, history,
                      word-wise completion)
src/renderer.js       full-screen redraw engine: transcript, wrapped prompt,
                      completion popup, streaming text, status line
src/theme.js          palettes (dark/light), truecolor SGR helpers
                      (paint/fg/bg), GNOME theme detection + live watch via
                      `gsettings monitor`
src/config.js         Config (user config ~/.config/lacli/config.json, env
                      overrides) + PROVIDERS registry (ollama, blablador,
                      openai, anthropic, mistral)
src/llm.js            chatStream(): SSE streaming for openai/ollama/anthropic,
                      non-streaming fallback, tool-call accumulation,
                      LLMError
src/tools.js          TOOL_DEFS (JSON schemas) + runTool() implementing
                      read/write/edit/bash/glob/grep with size caps
src/commands.js       slash-command registry (buildCommands) + completions
test/core.test.js     unit tests (node:test, zero deps) — run with `npm test`
test/smoke.py         end-to-end pty test: spawns the TUI in a real pseudo
                      terminal, types, checks the captured screen
scripts/build-deb.sh  builds dist/lacli_<ver>_all.deb with plain dpkg-deb
debian/               debhelper source packaging (dpkg-buildpackage route)
```

There is no `src/agent.js`; the agent loop lives in `App.turn()` /
`App.agentLoop()` inside `src/app.js`.

## Control flow (the important path)

1. `bin/lacli.js` → `startApp(argv)` in `src/app.js`.
2. `App.start()` enters the alt screen, installs the key listener, starts
   the GNOME theme watcher, then awaits `App.loadSession()` when
   `-c`/`--continue`/`-r`/`--resume` (or `config.autoResume`) is set.
3. Every keystroke: `Terminal._dispatch` decodes bytes into key events
   (`{key:'char',char}`, `{key:'enter'}`, `{key:'up'}`, …) → `App.onKey` →
   `LineEditor` mutates → `App.refreshPrompt()` → `Renderer.setPrompt`.
4. On Enter: `/…` → `runCommand`; otherwise the text is appended to the
   transcript and `this.messages`, then `agentLoop()` runs up to 24 turns:
   `turn()` streams one completion; if it contains tool calls, each is
   confirmed (y/N, or auto-approved), executed via `runTool`, the output is
   pushed back as a `role:'tool'` message, and the next turn continues.
5. `Renderer.draw()` is called after *every* state change. It repaints the
   transcript incrementally (only lines not yet drawn), then places busy
   line, streamed text, completion popup, wrapped prompt, and status line,
   and finally parks the hardware cursor on the prompt's edit position.

## Renderer invariants (break these = visual corruption)

The renderer uses **absolute positioning** (`moveTo(row,col)`) for
everything. These are the traps that have already bitten once:

- **Never recompute layout positions after drawing.** `draw()` records
  `promptStart` where the prompt block is actually placed and uses it for
  the caret. The old code recomputed the row after the clear-below loop and
  put the caret at the screen bottom while the text sat at the top.
- **Never do a blanket `clearLine` at the start of `draw()`.** The transcript
  loop only rewrites lines `>= this._drawn`; a blanket clear erases row 1 on
  every repaint. Every row is cleared just before it is written instead.
- **Any line longer than `width` must be wrapped or hard-split.** A line
  wider than the terminal wraps past the last row on real terminals and
  desyncs all absolute cursor math. `wrapAnsi()` word-wraps, `hardSplit()`
  splits mid-token (URLs, long code) while carrying SGR state onto
  continuation lines. `wrapAnsi` splits on whitespace only — do not assume
  it handles long tokens.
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
  `theme`, `zen`, `autoApprove`, `providers`). Env overrides: `LACLI_*`
  (see `config.js`).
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
  (e.g. Blablador) to `src/config.js`; the .deb is published as-is.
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
- Tool results: content is capped at 20 000 chars; bash output at 8 000;
  transcript display at 600 chars (`turn()` truncates the *shown* copy,
  the full output goes back to the model).
- `/compact` replaces old history with a model-generated summary keeping
  the last 6 messages.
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
  note is displayed).

## Testing

```sh
npm test                 # node --test (all unit tests, ~17)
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
  `XDG_CONFIG_HOME` and a stub model server; it checks content, not
  geometry. It writes `test/smoke-raw.txt` on failure.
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
./scripts/build-deb.sh          # → dist/lacli_0.1.0_all.deb (dpkg-deb only)
./scripts/build-deb.sh 0.2.0    # version override (package.json stays)
dpkg-buildpackage -us -uc -b    # debhelper route (needs debhelper, fakeroot)
```

- `scripts/build-deb.sh` is the everyday path: stages `src/` +
  `bin/lacli.js` into `/usr/lib/lacli` + `/usr/bin/lacli`, no extra tooling.
  It reads the version from `package.json` **only** — the debhelper
  `debian/changelog` is independent; keep both in sync when releasing.
- Installed layout: sources live at `/usr/lib/lacli/src/`, binary at
  `/usr/bin/lacli`; `bin/lacli.js` resolves the entry from either layout.

## Conventions

- Single quotes, 2-space indent, semicolons, ESM. Section banner comments
  (`// --- name ---`) separate areas of a file.
- Error messages shown to the user go through `renderer.appendText(paint(...))`
  with palette roles (`err`, `warn`, `dim`, `accent`), never bare strings.
- Comments explain *why*, not *what*; the codebase favors short dense
  functions over abstractions.
- Keep additions consistent with the zen ethos: fewer files, fewer options,
  no config knobs unless they earn their place.