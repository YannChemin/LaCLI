# LaCLI

> A zen terminal agent. No banner, no logo, no noise — just you and the work.

LaCLI is a minimalistic, zero-dependency CLI agent in the spirit of Mistral
Vibe / Claude Code, rebuilt for calm: it opens straight to a prompt, adapts
seamlessly to your running GNOME theme (dark or light, live), and stays out
of the way.

```
❯
```

That's the whole interface.

## Features

- **Zen by default** — no startup banner, no version lines, no mascot. One
  prompt, one status line, a transcript.
- **GNOME theme adaptation** — reads `org.gnome.desktop.interface`
  (`color-scheme`, `gtk-theme`) and watches for changes with `gsettings
  monitor`. Switch your desktop between dark and light and LaCLI repaints
  instantly in truecolor. Force with `/theme dark|light|auto`.
- **Slash commands & shortcuts** — everything is reachable from the keyboard.
- **Copy what you see** — `ctrl+y` sends the last answer to the system
  clipboard (`wl-copy` / `xclip` / OSC 52); `ctrl+p` releases mouse capture so
  you can select transcript text natively, then press it again to get wheel
  scrolling back.
- **Typing while the agent runs** — the prompt stays free: keystrokes edit
  your draft and never touch the running LLM. `enter` queues the line (it is
  sent right after the current turn), `esc` / `ctrl+c` interrupt. While an
  approval is waiting, entry is temporarily disabled until the question is
  answered (`y` `a` `f` `n` `s` or `ctrl+a`); the pending draft is restored
  afterwards.
- **TODO runs** — point it at a `TODO.md` and it keeps going, without a step
  limit, until the work is finished or a design choice needs you. See
  [TODO runs](#todo-runs).
- **Background jobs** — slow commands keep running while the agent works or
  rests, and their result wakes it up, so you do not have to type "continue".
  See [Background jobs](#background-jobs).
- **Rolled-up details** — tool output is collapsed to one dim hint line
  (`└ N lines rolled up`) so file dumps never flood the screen or push the
  prompt away. Toggle with `/details` or `ctrl+t`, expand just the last call
  with `/details last`, or start expanded with `"details": true` in config.
- **Agentic tools** — read, write, edit, bash, glob, grep. Reading and
  data-gathering are free everywhere (files, git log/status/diff/branch, DB
  queries, system info, read-only CLI queries); writes inside the launch folder
  are too. What happens to everything else is yours to choose: see
  [Approval modes](#approval-modes).
- **Approval modes** — `plan` (read, never change), `ask` (confirm every
  call), `guarded` (the default: free reads, free in-folder writes, ask for the
  rest), `auto` (act, but a mutating shell command still wants a human) and
  `yolo` (nothing ever asks). Rules in `config.json` override the mode, a
  remembered `always` answer overrides the default, and a short list of
  dangerous commands is never skipped automatically. Policies borrowed from
  [opencode](https://github.com/anomalyco/opencode),
  [aider](https://github.com/Aider-AI/aider) and
  [goose](https://github.com/aaif-goose/goose) — see the linked section.
- **Read-only greenlist** — the full Debian read-only tool surface (≈200
  commands: `grep`/`rg`/`fd`, `ps`/`lsof`/`journalctl`/`dmesg`, `dig`/`ss`/
  `ip`, `docker ps`/`kubectl get`/`gh pr list` read verbs, `dpkg -l`/`apt
  list`/`pip list` queries, …) is auto-approved and completes in the prompt:
  type a command prefix and press `tab` to insert it (read `git` subcommands
  complete too). Mutating forms (`rm`, `git push`, `docker rm`, `sed -i`, …)
  still prompt.
- **Auto-compact** — LaCLI keeps a running idea of how full the model's context
  window is (from what the server reports, the model table, or your config) and,
  once the conversation passes half of it, summarizes the old turns into one
  digest *before* sending the next request, so a long session shrinks into a
  summary instead of failing with `HTTP 400`. `/context` shows the numbers,
  `/compact on|off` and `autoCompact` in config set the habit.
- **Providers** — Ollama, OpenAI, Anthropic, Mistral, or any OpenAI-compatible
  endpoint; switch at any time with `/provider`.
- **Zero dependencies** — plain Node.js ≥ 18, raw-mode terminal, ANSI
  truecolor. Nothing to install but the binary.
- **Cross-agent resume** — `lacli -c` / `--continue` (or `-r` / `--resume`)
  discovers previous sessions for the launch folder from LaCLI, Vibe, Claude
  Code, OpenCode, Goose and Aider, evaluates freshness and relevance, and
  continues from the latest one. Use `/sessions` to inspect them and
  `/resume <source|id>` to pick a specific one.

## Install

```sh
git clone https://github.com/YannChemin/LaCLI.git
cd LaCLI
npm link        # or: node bin/lacli.js
```

No `npm install` needed — there are no dependencies.

### Debian package

```sh
./scripts/build-deb.sh          # builds dist/lacli_<version>_all.deb
sudo dpkg -i dist/lacli_0.2.12_all.deb
lacli
```

The package installs the runtime under `/usr/lib/lacli`, the launcher at
`/usr/bin/lacli`, and depends only on `nodejs (>= 18)`. A `debian/` source
package layout is also provided for `dpkg-buildpackage` / `debuild`.

## Usage

```sh
lacli                      # start a session
lacli -c                   # continue from the latest previous agent session here
lacli --resume opencode    # continue from the latest OpenCode session here
lacli "explain this repo"  # start with an initial prompt
lacli --no-resume          # ignore config.autoResume
lacli --mode plan          # read and inspect, change nothing
lacli --auto               # act freely, but mutating shell still asks
lacli --context 262144     # the window your server really has, where the table guesses
LACLI_THEME=light lacli    # force a theme for this run
```

`-c`, `--continue`, `-r` and `--resume` all look for cached conversations in
and about the current folder (LaCLI, Vibe, Claude Code, OpenCode, Goose,
Aider), rank them by recency with a folder-relevance tie-breaker, and replay
the newest one so the LLM can pick up where the previous agent left off.
Set `"autoResume": true` in `~/.config/lacli/config.json` to always do this on
startup.

### Commands

| Command | What it does |
|---|---|
| `/help` | show help |
| `/model [id]` | list all models (all providers, local servers auto-detected) or switch  [/model <id>] |
| `/provider <name>` | switch provider (ollama, openai, anthropic, mistral, custom) |
| `/clear` | clear the transcript |
| `/zen` | toggle zen mode (hide the status line) |
| `/theme auto\|dark\|light` | force the color theme |
| `/context` | how full the model's window is and where the limit came from |
| `/compact [on\|off\|status]` | summarize and shrink conversation history now, or set the habit |
| `/todo [<request>\|new\|check\|convert\|stop]` | work through `TODO.md` until it is finished or needs you |
| `/jobs [kill <n> \| checkin on\|off]` | list background jobs, stop one, or switch the check-in on silent jobs |
| `/save` | save transcript to a file |
| `/mode [plan\|ask\|guarded\|auto\|yolo]` | show or set the approval mode |
| `/permissions [clear]` | show the rules and remembered grants, or drop them |
| `/writes [add\|remove <folder>]` | show, open or close folders for editing |
| `/approve` | switch between `guarded` and `auto` |
| `/copy` | copy the last answer to the clipboard |
| `/mouse [on\|off]` | toggle mouse capture (off = native text selection) |
| `/details [on\|off\|last]` | roll up / expand tool output details |
| `/cwd` | show working directory |
| `/sessions` | list previous agent sessions for this folder |
| `/resume [source\|id]` | load a previous session |
| `/mcp` | list/use MCP tool servers |
| `/quit` | exit |

The vim verbs work too, with or without the space: `:q`, `:qa`, `:q!`, `:wq`,
`:x`, `:exit`, `:stop`, `:quit` all exit, `:h` / `:man` show help, `:w file`
saves the transcript, and `:wq` / `:x` save then exit. Any other colon command
is one LaCLI does not know, so it goes to the model as a question.

### Keys

| Key | Action |
|---|---|
| `enter` | send |
| `tab` / `shift-tab` | complete `/commands` and greenlisted read-only bash commands |
| `↑` `↓` | history |
| `ctrl+u` / `ctrl+k` | cut line |
| `ctrl+y` | copy last answer to clipboard |
| `ctrl+p` | mouse capture off (select text with the mouse) / back on |
| `ctrl+t` | roll up / expand tool output details |
| `enter` (while running) | queue the line; it runs after the current turn (Esc still interrupts) |
| `y` `a` `f` `n` `s` (while an approval waits) | run once · always remember · open the folder for writing · decline · skip the rest of this answer |
| `ctrl+a` | accept everything for this session (also answers a waiting approval); again to go back |
| `ctrl+l` | redraw |
| `esc` | interrupt |
| `ctrl+d` / `ctrl+c` | quit (on empty line) |
| `ctrl+z` | suspend |

## Approval modes

A **mode** is the default posture, a **rule** is what you wrote down, a **grant**
is what you answered `a` to. They are consulted in that order, and one thing
outranks all three.

| Mode | What it does |
|---|---|
| `plan` | reads, searches and read-only commands run; anything that changes something is refused without asking, and the model is told to describe the change instead of attempting it |
| `ask` | every tool call is confirmed, reads included — and a blank line means yes |
| `guarded` | the default: reading and querying free, writes inside the launch folder free, everything else asks |
| `auto` | acts without asking, except a mutating shell command, which still wants a human |
| `yolo` | never asks, not even for the floor below; the transcript still records what it stepped over |

`/mode <name>` switches and remembers it. `--mode <name>`, `$LACLI_MODE` and
`"mode"` in the config pick one at startup; `--plan`, `--ask`, `--auto`,
`--yes`, `--yes-always`, `--yolo` and `--dangerously-skip-permissions` are
accepted as spellings of the same five, and `/approve` still toggles
`guarded` ↔ `auto` the way it always did (an old `"autoApprove": true` config
keeps working as `auto`).

### The prompt

```
?  allow bash: git push origin main? [y/a/n/s]
  a → always: git push *
```

| Key | Meaning |
|---|---|
| `y` | run this one |
| `a` | run it, and remember the pattern shown so its family never asks again |
| `f` | run it, and open its folder for writing, which counts in `guarded` mode |
| `n` | decline this one |
| `s` | decline this one and the rest of this answer (the turn keeps going) |
| `ctrl+a` | run it, and accept everything after it |
| `enter` | the mode's default: yes in `ask`, no everywhere else |

`ctrl+a` works at any time, not only at a prompt. It switches the session to
`yolo`, so mutating shell commands and the risk floor stop asking too; rules you
wrote in `config.json` still apply. It is never saved: pressing it again returns
to the previous mode, and the next start uses the configured one.

The prompt says what it is asking about: a risk the floor spotted, or the third
identical call in a row. Those two offer no `a` — there is nothing general to
learn from them. Neither does a command LaCLI cannot summarise (one with
`$( … )`, a redirection, or an unbalanced quote), because no pattern describes it.

`a` on a write remembers that one file, not the write tool. `a` on a read or a
search remembers the folder.

At startup LaCLI also asks once whether the launch folder is open for writing.
`/writes` shows the open folders and changes them later; `"writes": ["~/src"]`
in the config does the same for good. Open folders may lie outside the launch
folder; every other place outside it is refused to `write` and `edit`. In
`guarded` mode edits in open folders do not ask; `ask` mode still confirms each one.

### Rules

`permissions` in `~/.config/lacli/config.json` maps each tool to effects on what
a call touches: a bash subcommand, a path, or `server:tool` for MCP. **Last
match wins, and no match means ask.**

```json
{
  "mode": "guarded",
  "permissions": {
    "bash": {
      "git *": "allow",
      "git push *": "ask",
      "npm run *": "allow",
      "rm *": "deny"
    },
    "edit": { "src/*": "allow", "*.env": "deny" },
    "mcp_call": { "*": "allow", "theirserver:*": "deny" }
  }
}
```

`*` spans anything (including `/`), `?` is one character, and a trailing `" *"`
also matches the bare prefix, so `git status *` covers plain `git status`. A
compound command is judged one subcommand at a time: `ls && rm -rf build` is
asked about as `rm`, not as `ls`. A denial that covers a whole tool removes it
from what the model is offered at all, so it does not keep reaching for it.

### Grants

Answering `a` writes `~/.config/lacli/permissions.json`, kept out of your config
so a stray keystroke can never clobber your provider settings:

```json
{ "permissions": [{ "action": "bash", "resource": "git push *", "effect": "allow" }] }
```

A grant settles an `ask` and nothing else: it cannot undo a `deny` you wrote,
and it is consulted *before* the read-only classifier, so your own answer always
beats an inferred one. `/permissions` shows the whole picture — mode, config
rules, grants — and `/permissions clear` drops the grants. A grants file LaCLI
cannot parse is left exactly as it is, unapplied, and the session says so
instead of silently starting over.

### The floor

Some commands are never run on an inferred or blanket yes: `sudo`, a remote
script piped into a shell, `dd` to a block device, a recursive delete of `/` or
`$HOME`, a forced or hook-skipping `git push`, `git reset --hard`, `DROP TABLE`,
`shutdown`, disabling services… They ask in every mode. `yolo` is the only way
to step over them, and the tool line then records what was stepped over.

If no approval is possible at all — input is piped, or nothing is there to
answer — an `ask` becomes a refusal with the reason in the transcript, never a
silent wait.

**Where this comes from.** The rule algebra (`{action, resource, effect}`, last
match wins, no match means ask, saved approvals as a fallback that cannot undo an
authored deny) is [opencode](https://github.com/anomalyco/opencode)'s. The three
postures with human answers outranking inferred ones, a security layer that
overrides even `auto`, and the "do not retry" decline text are
[goose](https://github.com/aaif-goose/goose)'s. The yes-default prompt, the one
command class no blanket mode may cover, and `(a)ll` / `(s)kip all` grouping are
[aider](https://github.com/Aider-AI/aider)'s.

## TODO runs

Name an existing `TODO.md` in a message ("do T3 of TODO.md"), or type `/todo`, and
LaCLI starts a run. It has no step limit and stops only when:

- **a decision is needed**: a design choice only you can make. The question and
  its options are shown; type your answer and the run goes on;
- **everything you asked for is finished**. After each item it goes straight on
  to the next one your request covers;
- you press `esc` or type `/todo stop`, or the model sends three replies in a row
  without doing any work.

A reply that just stops, without one of these signals, sends the model back to
work. What you type during a run reaches it at the next step. Approvals still
ask: choose `/mode auto` or press `ctrl+a` for a run that nobody watches.

### The TODO.md format

```markdown
# TODO

## Import

- [x] T1: Read the header
  - Goal: band centres and widths come from the file
  - Done when: `npm test` passes
  - Result: parser added, 12 tests pass
- [?] T2: Store the cube
  - Goal: a cube can be reopened without the source file
  - Done when: reopening gives identical values
  - Question: which layout should be the default?
  - Options: A) tiled B) one file per band
- [ ] T3: Write the manual page
  - Goal: every option is explained
  - Done when: the page builds without warnings
  - Where: docs/
  - After: T2
```

| State | Meaning |
|---|---|
| `[ ]` | open |
| `[~]` | in progress |
| `[x]` | done, with a `Result:` line |
| `[?]` | waiting for you, with `Question:` and `Options:`; answer in the chat or as `Decision:` in the file |
| `[-]` | dropped |

Item numbers are unique and never reused. `Goal` and `Done when` are required on
open items; `Where` and `After` (items that come first) are optional. LaCLI writes
states, results and questions into the file itself, and the status line counts
the items done.

`/todo new` creates a file and `/todo check` lists what differs from the format.

### Files in another format

This is the only format LaCLI works with. When it starts in a folder whose
`TODO.md` differs, it has the model convert the file straight away; the same
happens before a run on a file elsewhere, and with `/todo convert`. LaCLI then
checks the result itself: mistakes and missing lines go back to the model up to
three times. The original is always kept in `~/.local/share/lacli/todo-backups/`.

If the conversion still fails, the original text is put back and LaCLI treats the
file like any other: the agent reads and edits it on request, but there is no TODO
run, no item count, and the usual step limit applies. It does not try that text
again until the file changes or you type `/todo convert`. The same goes for `plan`
mode, where nothing is converted. `esc` stops a conversion and also puts the
original back.

## Background jobs

A model only exists while a request is running, so it cannot wait for anything
by itself. LaCLI does the waiting:

- `bash` with `background: true` returns at once with a job number. A command
  that outlasts its timeout (30 s by default) becomes a job too, instead of being
  killed, and so do processes left behind by `command &`.
- When a job ends, the agent gets its exit status, its last output and the
  request it was started for. If the agent is idle this starts a new turn; if it
  is working, the news goes out with its next request.
- The agent can use `job_output`, `job_wait` and `job_kill`; you have `/jobs`.

Jobs start at most `"jobWakeLimit"` turns (10) between two of your messages.
After Esc nothing resumes until you write again; the results are then included.
Jobs keep running when you quit: LaCLI prints their process group and log file.
Logs live in `~/.local/share/lacli/jobs/` for 14 days. Commands have no terminal,
so `sudo` cannot ask for a password.

**Check-in (off by default).** With `/jobs checkin on`, a job that prints nothing
for a few minutes wakes the agent once, so it can judge whether the job is stuck.
In the config: `"jobCheckins": true` and `"jobCheckinMinutes": 5`;
`LACLI_JOB_CHECKINS=1` or `0` overrides it for one run. It costs a model request per
silent job, which is why it is off.

LaCLI also follows up on truncated and empty replies, retries when the model
server is silent for `"stallSeconds"` (290), and says so when it stops after
`"maxSteps"` requests (50).

## Context window & auto-compact

A session that runs long enough eventually stops fitting. LaCLI keeps a running
estimate of how much of the model's window the next request would carry, and when
it passes **half** the window it summarizes the old turns into one digest *before*
sending — so a long session degrades into a summary plus recent work instead of an
`HTTP 400: This model's maximum context length is 262144 tokens`.

**How full it thinks it is**, best source first:

1. what the server reported for the last prompt of this shape (`usage
   prompt_tokens`), plus a characters÷4 estimate of everything appended since;
2. a plain characters÷4 estimate of the transcript when the server says nothing
   (Ollama and most local servers do);
3. the window itself, taken in this order: `"contextWindow"` in the config or
   `$LACLI_CONTEXT_WINDOW` or `--context`, then a number a server stated in an
   error it just returned (learned per model for the session), then the built-in
   table for the model id, then 32768 as the "an ordinary chat window" last
   resort.

Learning from the refusal is what makes an unknown local model work: the first
oversized request fails, LaCLI reads `262144` out of the message, compacts
against that, and sends the same turn again — one retry, then a real error.

| knob | default | how to change it |
|---|---|---|
| `autoCompact` | `true` | `"autoCompact": false` in config, `/compact off`, `--no-autocompact` |
| `compactAt` | `0.5` | `"compactAt": 0.75` in config (fraction of the window) |
| `contextWindow` | per model | `"contextWindow": 262144`, `$LACLI_CONTEXT_WINDOW`, `--context 262144` |

`/context` prints the whole story — used, window, percentage, where the window
came from, and the last prompt the server actually counted. A bare `/compact` does
it on demand at any size, `/compact status` is `/context`, `/clear` resets the
counters, and the status line grows a `· 61% ctx` once the fill is worth watching.

What survives a compaction: the system prompt, a summary written by the model
itself, and the last few messages of real work. Tool calls and their output
fold into the summary as text (`[calls: bash("git push")] → [result] …`), so the
model still knows what it did. If a summarising model refuses to summarize, the
turns are still trimmed rather than resent to a window that already said no.

## Providers & keys

The default provider is Ollama (local, no key needed). For hosted providers
set the usual environment variable:

```sh
export OPENAI_API_KEY=...
# or: ANTHROPIC_API_KEY, MISTRAL_API_KEY
```

Any OpenAI-compatible endpoint works via the `custom` provider:

```sh
export LACLI_API_BASE=https://your-endpoint.example/v1
export LACLI_API_KEY=...
export LACLI_MODEL=your-model-id   # optional, otherwise discovered live
# or store the key in a file:
echo "sk-..." > ~/.lacli_key
```

Config lives in `~/.config/lacli/config.json`. Private or corporate
endpoints can be declared there as named providers (kept out of the
package):

```json
{
  "provider": "mycorp",
  "model": "my-model",
  "providers": {
    "mycorp": {
      "name": "MyCorp AI",
      "kind": "openai",
      "baseURL": "https://ai.mycorp.example/v1",
      "apiKeyEnv": ["MYCORP_API_KEY"],
      "apiKeyFile": ["~/.mycorp_key"],
      "models": [{ "id": "my-model", "label": "MyCorp model" }],
      "defaultModel": "my-model"
    }
  }
}
```

Custom providers appear in `/provider` and `/model` like built-ins.

### Settings

Everything in `~/.config/lacli/config.json` is optional:

| Key | Default | Meaning |
|---|---|---|
| `provider`, `model` | Ollama | what to talk to; saved by `/provider` and `/model` |
| `providers` | — | your own endpoints, as above |
| `mcpServers` | — | extra MCP tool servers |
| `mode` | `guarded` | approval mode; `$LACLI_MODE` wins |
| `permissions` | — | approval rules, see [Rules](#rules) |
| `writes` | — | folders open for editing, also outside the launch folder |
| `zen` | `false` | hide the status line |
| `details` | `false` | start with tool output expanded; also `LACLI_DETAILS=1` |
| `autoResume` | `false` | continue the latest session at startup |
| `autoCompact` | `true` | summarize old turns by itself |
| `compactAt` | `0.5` | how full the window may get first |
| `contextWindow` | from the model | window size in tokens; also `$LACLI_CONTEXT_WINDOW` |
| `maxSteps` | `50` | model requests per message before LaCLI pauses and says so (no limit in a TODO run) |
| `stallSeconds` | `290` | silence from the server before a retry; more than 300 has no effect |
| `jobWakeLimit` | `10` | turns that jobs may start between two of your messages |
| `jobCheckins` | `false` | look at jobs that go silent; `$LACLI_JOB_CHECKINS` wins |
| `jobCheckinMinutes` | `5` | how long a job may be silent first |

The theme is not stored: use `/theme`, `--theme` or `$LACLI_THEME`.

### Running mistral-large-latest from a network server

To use `mistral-large-latest` served from a machine on your network
(e.g. `10.42.0.89` running Ollama or vLLM on port `11434`), point the
`custom` provider at it:

```sh
export LACLI_API_BASE=http://10.42.0.89:11434/v1   # Ollama
export LACLI_API_KEY=ollama                        # any non-empty string
export LACLI_MODEL=mistral-large-latest
lacli
```

Or declare it persistently in `~/.config/lacli/config.json`:

```json
{
  "provider": "mistral-net",
  "model": "mistral-large-latest",
  "providers": {
    "mistral-net": {
      "name": "Mistral (10.42.0.89)",
      "kind": "openai",
      "baseURL": "http://10.42.0.89:11434/v1",
      "apiKeyEnv": ["MISTRAL_NET_API_KEY"],
      "models": [{ "id": "mistral-large-latest", "label": "Mistral Large (net)" }],
      "defaultModel": "mistral-large-latest"
    }
  }
}
```

Then run `lacli` and switch with `/provider mistral-net`. The model is
also listed under `/model` once the server is reachable.

Notes:

- If the endpoint requires no auth, set `LACLI_API_KEY` to a placeholder
  (`ollama`, `none`, …); some servers reject requests without one.
- For vLLM/TGI instead of Ollama, use the server's port (commonly `8000`)
  and the model id it exposes.
- Verify reachability first: `curl http://10.42.0.89:11434/v1/models`.

## Layout

```
bin/lacli.js      entry point
src/theme.js      GNOME theme detection + live monitoring
src/config.js     providers, config persistence, model discovery
src/llm.js        streaming chat (OpenAI-compatible + Anthropic)
src/tools.js      agent tools (read/write/edit/bash/glob/grep, job_*, mcp_*)
src/todo.js       TODO.md format and TODO run instructions
src/jobs.js       shell processes, background jobs, MetaMonitor slots
src/mcp.js        MCP tool servers
src/resume.js     finding sessions of other agents
src/approval.js   read-only command classifier (what counts as harmless bash)
src/policy.js     approval modes, rules, grants, risk floor
src/context.js    context accounting (token estimate, window table, overflow errors)
src/terminal.js   raw-mode terminal, key decoding, line editor
src/renderer.js   append-only transcript, markdown rendering
src/clipboard.js  system clipboard (wl-copy/xclip/xsel, OSC 52 fallback)
src/commands.js   slash commands
src/app.js        wiring, agent loop, sessions
scripts/          build-deb.sh (Debian package builder)
debian/           Debian source package layout
test/             unit tests + pty smoke tests
```

## Tests

```sh
npm test                 # unit tests
python3 test/smoke.py    # end-to-end pty tests
```

## License

[Unlicense](LICENSE) — free and unencumbered software released into the
public domain.