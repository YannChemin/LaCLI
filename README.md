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
  your draft. `enter` hands the line to the agent, which reads it at its next
  step, so you can correct its course; `esc` / `ctrl+c` interrupt. A draft
  survives an approval question.
- **Unattended work** — `/goal all tests pass --check "npm test"` or a `TODO.md`,
  and LaCLI works until the goal is met and checked, without a question in
  between. See [Unattended work](#unattended-work).
- **Plan, then build** — in `plan` mode the agent studies the code, asks about the
  open choices and presents a plan; one key starts the work.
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
  rest), `auto` (work alone inside the project, ask before what leaves it or
  cannot be undone) and `yolo` (nothing ever asks). `shift+tab` goes round
  `guarded`, `auto` and `plan`. Rules in `config.json` override the mode, a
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
- **Auto-compact** — long sessions go on: shortly before the model's window is
  full, LaCLI removes old tool output and, if that is not enough, replaces the
  older conversation by a handover. See
  [Context window](#context-window--auto-compact).
- **Hooks** — your own commands before or after a tool call, or when the agent is
  done. See [Hooks](#hooks).
- **Helpers** — for a question that takes many searches, the agent sends a
  read-only helper and gets only its report, which keeps the conversation
  short. See [Helpers](#helpers).
- **Undo** — `/undo` puts back the files changed since your last message, also
  those that shell commands changed, and `/redo` brings the changes back. See
  [Undo](#undo).
- **Project instructions** — `AGENTS.md` (or `CLAUDE.md`) is read at the start,
  and that of a subfolder when the agent first works there.
- **Headless** — `lacli -p "…"` for scripts and cron.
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
sudo dpkg -i dist/lacli_0.3.12_all.deb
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
lacli --auto               # work alone inside the project
lacli --goal "all tests pass" --check "npm test"   # unattended, until it is true
lacli -p "summarize the last commit"               # answer on stdout, no screen
git diff | lacli -p "review this"                  # with text from a pipe
lacli --context 262144     # the window your server really has, if it does not say
LACLI_THEME=light lacli    # force a theme for this run
```

With `-p` nobody can approve anything, so what needs approval is refused; add
`--auto` to let it change the project, and `--goal` to let it work until done. The
exit status is 0 when done, 1 after an error, and 2 when a run stopped because it
needs you.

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
| `/effort [low\|medium\|high\|xhigh\|max\|default]` | how much the model thinks |
| `/provider <name>` | switch provider (ollama, openai, anthropic, mistral, custom) |
| `/clear` | clear the transcript |
| `/zen` | toggle zen mode (hide the status line) |
| `/theme auto\|dark\|light` | force the color theme |
| `/context` | how full the model's window is and where the limit came from |
| `/compact [<what to keep>\|on\|off\|status]` | replace the older conversation by a handover now, or set the habit |
| `/goal <objective> [--check <command>]` | work unattended until the objective is met; also `/goal pause`, `resume`, `clear` |
| `/todo [<request>\|new\|check\|convert\|stop]` | work through `TODO.md` until it is finished or needs you |
| `/undo` | put back the files changed since your last message, see [Undo](#undo) |
| `/redo` | do again what `/undo` took back |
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
| `tab` | complete `/commands` and greenlisted read-only bash commands |
| `↑` `↓` | history |
| `ctrl+u` / `ctrl+k` | cut line |
| `ctrl+y` | copy last answer to clipboard |
| `ctrl+p` | mouse capture off (select text with the mouse) / back on |
| `ctrl+t` | roll up / expand tool output details |
| `shift+tab` | next mode: `guarded` → `auto` → `plan`, for this session |
| `enter` (while running) | tell the agent, which reads it at its next step; commands run when it is done |
| `y` `a` `f` `n` `t` `s` (while an approval waits) | run once · always in this project · open the folder for writing · decline · decline and say what to do instead · skip the rest of this answer |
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
| `plan` | reads, searches and read-only commands run; anything that changes something is refused. The model presents a plan, and you start the work with `1` (unattended) or `2` (asking), or type what should be different |
| `ask` | every tool call is confirmed, reads included — and a blank line means yes |
| `guarded` | the default: reading and querying free, writes inside the launch folder free, everything else asks, a program LaCLI does not know included |
| `auto` | works alone inside the project and the temporary folder: edits, builds, tests, deleting build output. Asks before what leaves the project or cannot be taken back, see below |
| `yolo` | never asks, not even for the floor below; the transcript still records what it stepped over |

`/mode <name>` switches and remembers it. `--mode <name>`, `$LACLI_MODE` and
`"mode"` in the config pick one at startup; `--plan`, `--ask`, `--auto`,
`--yes`, `--yes-always`, `--yolo` and `--dangerously-skip-permissions` are
accepted as spellings of the same five, and `/approve` still toggles
`guarded` ↔ `auto` the way it always did (an old `"autoApprove": true` config
keeps working as `auto`).

### What `auto` asks about

- files outside the project, the temporary folder and the open folders, through
  links and in shell commands too;
- git: commits, pushes, tags, merges, rebases, and whatever may discard work that is
  not committed (`reset`, `clean`, `checkout -- file`, `stash`), or `.git` itself. In a
  throwaway repository in the temporary folder only pushes ask;
- deleting the whole project, or a path only the shell knows (`rm -rf "$DIR"`);
- other machines and the network: `ssh`, `rsync` to a host, uploads, publishing a
  package, `gh`, cloud tools;
- the system: packages, services, global installs, stopping programs by name.

To allow one of them for good, write a rule, for example
`"bash": { "git commit *": "allow" }`; an `"ask"` rule works the other way round.

`auto` reads commands, it does not confine them. A script the agent wrote can still
do anything your account can, so use a container or another account for work you do
not trust.

### The prompt

```
?  allow bash: git push origin main? [y/a/n/t/s]
  a → always in this project: git push *
```

| Key | Meaning |
|---|---|
| `y` | run this one |
| `a` | run it, and remember the pattern shown for this project |
| `f` | run it, and open its folder for writing, which counts in `guarded` mode |
| `n` | decline this one |
| `t` | decline it, and type what the agent should do instead |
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

For programs that run or delete whatever they are given (`python3`, `bash`, `rm`,
`curl`, `xargs`, …) `a` remembers the exact command, not the program.

`a` on a write remembers that one file, not the write tool. `a` on a read or a
search remembers the folder.

At startup LaCLI also asks once whether the launch folder is open for writing.
`/writes` shows the open folders and changes them later; `"writes": ["~/src"]`
in the config does the same for good. Open folders may lie outside the launch
folder; `write` and `edit` ask for every other place outside it. In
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

An `ask` you write is always asked, also for reading, in open folders and in `plan` and
`auto`; only your own "always" answer settles it. So leave `"*": "ask"` out for `bash`
unless you want to confirm every `ls`: what no rule names is asked about anyway when it
changes something.

Each rule holds for one tool. `"read": { "secret/*": "deny" }` closes the `read` tool, but
`grep` and a shell command such as `cat secret/key` can still show the file. Rules are no
protection for secrets: keep those out of reach of the account LaCLI runs in.

### Grants

Answering `a` writes `~/.config/lacli/permissions.json`, kept out of your config
so a stray keystroke can never clobber your provider settings:

```json
{ "permissions": [{ "action": "bash", "resource": "git push *", "effect": "allow", "project": "/home/you/src/app" }] }
```

A grant holds in the project it was given in. Grants without `project`, from
versions before 0.3.0, still hold everywhere, except for what `auto` asks about.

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

## Unattended work

Settle the questions first, then let LaCLI work. There are two ways to say what
should be true at the end:

```
/goal the import reads all five formats --check "npm test"
/todo                       # the open items of TODO.md
```

Naming an existing `TODO.md` in a message ("do T3 of TODO.md") starts a run as well,
and so does answering a plan with `1`.

**During a run** there is no step limit and nothing asks. In `guarded` or `ask` mode
LaCLI asks once at the start whether it may work unattended; yes means `auto` until
the run ends. What `auto` would ask about is refused instead, the agent looks for
another way, and the refused actions are listed at the end. What you type reaches the
agent at its next step. Errors of the model server are retried, with growing pauses.

**The agent does not decide alone that it is finished.** When it says so:

1. the check command has to succeed (`--check`, or `"check"` in the config). If it
   fails, its output goes back to the agent;
2. a separate request reviews the evidence in the conversation: command output, test
   results, file contents. What is missing goes back to the agent.

**A run ends** when both agree, and pauses when

- only you can make the next choice: the question and its options are shown, and your
  answer makes it go on;
- three reviews in a row find no progress, or after 50 rounds (`"maxRounds"`);
- the model server stays away, or you press `esc`.

Type `continue` to resume a paused run, also after `lacli -c` in a later session.
With `"notify": true` in the config, a bell and a desktop notification tell you when
a run ends or needs you.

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

**Check-in.** In an unattended run, a job that prints nothing for a few minutes
wakes the agent once, so it can judge whether the job is stuck. Elsewhere this is off,
because it costs a model request per silent job: `/jobs checkin on`, or
`"jobCheckins": true` and `"jobCheckinMinutes": 5` in the config, or
`LACLI_JOB_CHECKINS=1` for one run.

LaCLI also follows up on truncated and empty replies, retries when the model
server is silent for `"stallSeconds"` (290), and says so when it stops after
`"maxSteps"` requests (50).

## Context window & auto-compact

LaCLI estimates how much of the model's window the next request would carry, and
makes room shortly before it is full. It keeps 15% free, at least 16k tokens (but
never more than a quarter of a small window): a 262k window is used up to 223k.

1. **Old tool output goes first.** The newest 40k tokens of it stay; for the rest the
   agent can run the tool again. Nothing that was said is lost.
2. **Then a handover.** The model writes down objective, requirements, decisions, work
   done and in progress, next steps, files and facts. Your own messages are quoted word
   for word, and the last 15k tokens of the conversation stay as they are. The next
   compaction updates the handover. `/compact the parser design` names something to keep.

If the handover fails, nothing is removed as long as the conversation still fits.

**The window** is taken from the first of these that is known:

1. `"contextWindow"` in the config, `$LACLI_CONTEXT_WINDOW` or `--context`;
2. what the server states, in its model list or in the error for a prompt that is too
   long (remembered for 14 days in `~/.local/share/lacli/windows.json`);
3. the built-in table for the model id.

When none is known, LaCLI does not guess: it compacts when the server says that the
prompt is too long, learns the number from the message, and sends the request again.
Ollama cuts long prompts without an error, so 32768 is assumed there until it reports
the window of the loaded model.

| knob | default | how to change it |
|---|---|---|
| `autoCompact` | `true` | `"autoCompact": false` in config, `/compact off`, `--no-autocompact` |
| `compactAt` | as late as is safe | `"compactAt": 0.6` in config (a share of the window) |
| `contextWindow` | see above | `"contextWindow": 262144`, `$LACLI_CONTEXT_WINDOW`, `--context 262144` |

`/context` shows the numbers and where the window came from, `/compact` compacts now,
and the status line shows the fill once it passes 25%.

## Project instructions

LaCLI reads `AGENTS.md` at the start of a conversation, or `CLAUDE.md` where there is
none, in every folder from the top of the git repository down to the launch folder.
`~/.config/lacli/AGENTS.md` holds for every project. `"instructions": false` turns
all of this off.

Folders below the launch folder can have such a file too. LaCLI hands it to the agent
together with the result of the first call that uses a file there or runs a command in
that folder, and shows `instructions: <file>`. So you can start in a folder with many
projects, and each one's notes come in when it is worked on. Searching does not count.

- At most 20,000 characters of a file, or a tenth of the context window if that is less.
- Notes that were cleared or compacted away are handed over again when next needed.
- Not read: notes in `node_modules`, `vendor` and `site-packages`, outside the launch
  folder, and those your [rules](#rules) deny or want to be asked about.
- Notes are instructions written by whoever wrote that project. They cannot change what
  needs your approval, but look at them before working in a project you do not trust.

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

### Caching, thinking and reply length

LaCLI uses what each model and server offers, without settings:

| | Claude | OpenAI, Mistral | vLLM, Ollama, DeepSeek and other compatible servers |
|---|---|---|---|
| Prompt cache | marks on the tools, the system prompt and the last two turns | the server's own, with a key per session | the server's own, if it has one |
| Thinking | adaptive, where the model has it | the model's default | the model's default |
| Earlier reasoning | sent back unchanged while the history before it is unchanged | — | sent back with its tool calls, if the server showed it |
| Reply length | the model's maximum | the server's default | the server's default |

With a cache, a step of a long session costs little more than what is new in it. The
start of the prompt therefore stays the same from step to step; changing the mode or the
model, starting a run, or making room makes the server read the conversation once more.
`/context` shows how much came from the cache.

Limits and model lists are read from the provider when a key is set. Claude Code logins
do not work here: Claude needs an API key, which is billed by use.

`/effort high` or `"effort"` sets how much the model thinks, and `"maxOutputTokens"` how
long a reply may be. If a server does not take one of these fields, LaCLI says so once
and goes on without it.

Some servers cache without saying so. From the repository, this measures it with made-up
text, using the provider, model and key of your config (15 requests, 10 of them long):

```bash
node scripts/cache-test.mjs            # --rounds 5 --tokens 20000 --provider P --model M
```

A gateway that passes Claude's cache marks on, other than OpenRouter, gets them with
`"cacheControl": true` in its provider entry.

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
| `autoCompact` | `true` | make room in the context by itself |
| `compactAt` | as late as is safe | share of the window to use before making room |
| `contextWindow` | from the server or the model | window size in tokens; also `$LACLI_CONTEXT_WINDOW` |
| `effort` | the model's default | `low`, `medium`, `high`, `xhigh` or `max`; saved by `/effort` |
| `maxOutputTokens` | see above | longest reply, in tokens |
| `maxSteps` | `50` | model requests per message before LaCLI pauses and says so (no limit in a run) |
| `explore` | `true` | read-only helpers, see [Helpers](#helpers) |
| `exploreModel` | the model in use | another model of the same provider for the helpers |
| `hooks` | — | your own commands at set moments, see [Hooks](#hooks) |
| `snapshots` | `true` | let `/undo` cover shell commands too, see [Undo](#undo) |
| `editChecks` | `true` | look for errors in each file the agent changes, see [below](#checks-after-an-edit) |
| `check` | — | command that must succeed before a run counts as done |
| `review` | `true` | review the evidence before a run ends |
| `unattended` | `true` | runs do not stop for approvals |
| `maxRounds` | `50` | reviews and failed checks before a run pauses |
| `notify` | `false` | bell and desktop notification when LaCLI needs you or is done |
| `instructions` | `true` | read `AGENTS.md` / `CLAUDE.md` |
| `stallSeconds` | `290` | silence from the server before a retry; more than 300 has no effect |
| `jobWakeLimit` | `10` | turns that jobs may start between two of your messages |
| `jobCheckins` | `false` | look at jobs that go silent, outside runs too; `$LACLI_JOB_CHECKINS` wins |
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

### Helpers

The agent has a tool named `explore`. It starts a helper with an empty conversation of its
own, which searches and reads until it can answer one question, and hands back a report.
What the helper read is then forgotten. The agent decides when to use it; you can also ask
for it ("use explore to find out where …"). Up to three helpers run side by side.

- A helper can only look: `read`, `grep`, `glob`, shell commands that are known to read only,
  and the read-only MCP tools. No mode and no rule gives it more, and it never asks.
  Calls that your [rules](#rules) deny, or want to be asked about, are refused.
- It costs extra requests, which count in the token number of the status line. It stops
  after 30 steps and reports what it has.
- `/details` shows what it looked at. `Esc` stops it.

`"exploreModel"` names a smaller or cheaper model for helpers, and `"explore": false`
removes the tool.

### Undo

Each message of yours is one step, and a whole unattended run is one step too. `/undo` can
be repeated, up to 20 steps back. It ends with the session.

For shell commands and MCP tools, LaCLI looks at the folder before and after each one. It
keeps the contents in a git store of its own in `~/.local/share/lacli/snapshots`, readable
only by you and deleted when LaCLI ends. Your repository is not touched, and the folder
does not have to be one.

A file that was also changed by something else is left alone and named. But what you save
**while** a command runs counts as changed by that command; `/redo` brings it back.

Not covered:

- files that `.gitignore` names, `node_modules`, `.venv`, `venv`, `.cache`, `__pycache__`;
- files over 2 MB (they are named when they changed) and repositories inside the folder;
- anything outside the folder LaCLI was started in, except through `write` and `edit`;
- what a background job changes after the command has returned;
- commits, branches and other things in `.git`: only the files come back.

Snapshots are off, and LaCLI says so, in the home folder, `/` and `/tmp`, without git, and in
folders with over 50,000 files or 1 GB to keep. `"snapshots": false` turns them off.

### Checks after an edit

When the agent changes a file with `write` or `edit`, LaCLI parses it and gives an error
back with the result, so the model can repair it at once. An error that was there before
is named as such. Built in: shell scripts (sh, bash), Python, JavaScript, JSON, TOML, and
PHP and Ruby if they are installed. These checks only read the file and never run it.
Files changed by shell commands are not checked.

`"editChecks": false` turns them off. Commands of your own go by extension; they are run
without a question, in the working folder, with the file in `$FILE`. An exit code other
than 0 means an error, and the output goes to the model:

```json
{ "editChecks": { ".py": "ruff check \"$FILE\"", ".tex": "chktex -q \"$FILE\"", ".json": false } }
```

### Hooks

`hooks` in `~/.config/lacli/config.json` names shell commands that LaCLI runs at three
moments. They are read at startup, and only from there: a project cannot bring its own.

```json
{
  "hooks": {
    "before": [{ "tool": "bash", "match": "make install *", "run": "echo 'I install myself'; exit 1" }],
    "after":  [{ "tool": ["write", "edit"], "match": "*.py", "run": "ruff format -q \"$FILE\"" }],
    "done":   [{ "run": "paplay ~/done.ogg" }]
  }
}
```

| Moment | When | What the exit code does |
|---|---|---|
| `before` | before a tool call, and before you are asked about it | 0 lets it through; anything else, or taking too long, refuses it, and the output tells the agent why |
| `after` | after a tool call | 0 is silent; otherwise the output goes to the agent |
| `done` | when the agent stops and it is your turn | a failure is shown to you |

- `tool` is the name of a tool or a list of them, `match` a pattern or a list, as in
  [Rules](#rules): part of a command line, a path, or `server:tool`. Without them a hook is
  for every call. `timeout` is in seconds (60).
- A hook runs with `sh` in the launch folder. It gets `$FILE` (full path, for `read`, `write`
  and `edit`), `$COMMAND` (for `bash`), `$LACLI_TOOL`, `$LACLI_HOOK`, for `done` also
  `$LACLI_STATE` (`done`, `paused`, `stopped`, `failed`), and everything as JSON on its
  standard input. Put quotes around the variables.
- When a formatter changes the file, the agent is told to read it again, and `/undo` covers it.
- Hooks run without a question, in every mode. Those in `before` hold for
  [helpers](#helpers) too. `after` is not run for background jobs or failed edits.
- A hook with an error in its settings is reported at startup and does not run; `lacli -p`
  then refuses to start.
- To close something for good, a `deny` [rule](#rules) is simpler than a hook. Neither stops a
  script the agent wrote from doing the same thing in another way.

## Layout

```
bin/lacli.js      entry point
src/paths.js      what a path means: home folder, links, inside or outside a folder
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
src/risk.js       what a shell command reaches: what `auto` asks about
src/app.js        wiring, keys, messages, sessions
src/agent.js      system prompt, agent loop, retries
src/toolcalls.js  what happens with each tool call: may it run, run it, answer
src/runs.js       unattended runs: /goal, /todo, check and review
src/compaction.js keeping the conversation inside the window
src/approvals.js  approval prompt, questions, plans, modes
src/panels.js     the other commands
src/explore.js    read-only helpers
src/hooks.js      the user's commands before and after tool calls
src/undo.js       /undo and /redo
src/snapshot.js   what shell commands changed, for /undo
src/check.js      look at a file after each change
src/instructions.js  AGENTS.md / CLAUDE.md
src/headless.js   lacli -p
src/cli.js        command line
scripts/          build-deb.sh (Debian package builder),
                  cache-test.mjs (does a server cache prompts?)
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