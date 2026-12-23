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
- **Agentic tools** — read, write, edit, bash, glob, grep, with an approval
  gate you can toggle off (`/approve`).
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
sudo dpkg -i dist/lacli_0.1.0_all.deb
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
| `/compact` | summarize and shrink conversation history |
| `/save` | save transcript to a file |
| `/approve` | toggle auto-approve of tool actions |
| `/copy` | copy the last answer to the clipboard |
| `/mouse [on\|off]` | toggle mouse capture (off = native text selection) |
| `/cwd` | show working directory |
| `/sessions` | list previous agent sessions for this folder |
| `/resume [source\|id]` | load a previous session |
| `/mcp` | list/use MCP tool servers |
| `/quit` | exit |

### Keys

| Key | Action |
|---|---|
| `enter` | send |
| `tab` / `shift-tab` | complete commands |
| `↑` `↓` | history |
| `ctrl+u` / `ctrl+k` | cut line |
| `ctrl+y` | copy last answer to clipboard |
| `ctrl+p` | mouse capture off (select text with the mouse) / back on |
| `ctrl+l` | redraw |
| `esc` | interrupt |
| `ctrl+d` / `ctrl+c` | quit (on empty line) |
| `ctrl+z` | suspend |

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
src/tools.js      agent tools (read/write/edit/bash/glob/grep)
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
node test/core.test.js   # unit tests
python3 test/smoke.py    # end-to-end pty tests
```

## License

[Unlicense](LICENSE) — free and unencumbered software released into the
public domain.