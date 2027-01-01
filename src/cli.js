// ---------------------------------------------------------------------------
// The command line.
// ---------------------------------------------------------------------------

import { modeNamed } from './policy.js';

const RESUME_SOURCES = new Set(['lacli', 'vibe', 'claude', 'opencode', 'goose', 'aider']);

/** Parse CLI arguments without launching the TUI (exported for tests). */
export function parseArgs(argv) {
  const opts = {};
  let theme = null;
  const promptParts = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--continue' || a === '-c' || a === '--resume' || a === '-r') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-') && (RESUME_SOURCES.has(next.toLowerCase()) || /^(ses_|[0-9a-f]{8}-)/i.test(next))) {
        opts.resume = next;
        i++;
      } else {
        opts.resume = true;
      }
    } else if (a.startsWith('--continue=') || a.startsWith('--resume=')) {
      opts.resume = a.split('=').slice(1).join('=');
    } else if (a === '--no-resume' || a === '--fresh') {
      opts.noResume = true;
      opts.resume = false;
    } else if (a === '--theme') {
      theme = argv[++i];
    } else if (a.startsWith('--theme=')) {
      theme = a.slice('--theme='.length);
    } else if (a === '--mode') {
      opts.mode = argv[++i];
      if (opts.mode == null) throw new Error('--mode needs one of: plan, ask, guarded, auto, yolo');
    } else if (a.startsWith('--mode=')) {
      opts.mode = a.slice('--mode='.length);
    } else if (a === '--plan') {
      opts.mode = 'plan';
    } else if (a === '--ask') {
      opts.mode = 'ask';
    } else if (a === '--guarded') {
      opts.mode = 'guarded';
    } else if (a === '--auto' || a === '--approve' || a === '--yes' || a === '--yes-always') {
      // aider's --yes-always and opencode's --auto: accept on the user's behalf,
      // but what leaves the project still needs a human.
      opts.mode = 'auto';
    } else if (a === '--yolo' || a === '--dangerously-skip-permissions') {
      // opencode keeps both as hidden aliases of one boolean; LaCLI splits them
      // because that flag is the only thing standing between auto and no floor.
      opts.mode = 'yolo';
    } else if (a === '-p' || a === '--print') {
      opts.headless = true;
    } else if (a === '--goal') {
      opts.goal = true;
    } else if (a === '--check') {
      opts.check = argv[++i];
      if (!opts.check) throw new Error('--check needs a command, e.g. --check "npm test"');
    } else if (a.startsWith('--check=')) {
      opts.check = a.slice('--check='.length);
    } else if (a === '--no-autocompact') {
      opts.autoCompact = false;
    } else if (a === '--autocompact') {
      opts.autoCompact = true;
    } else if (a === '--context') {
      const n = Number(argv[++i]);
      if (!(n >= 512)) throw new Error('--context needs a token count, e.g. --context 262144');
      opts.contextWindow = n;
    } else if (a.startsWith('--context=')) {
      const n = Number(a.slice('--context='.length));
      if (!(n >= 512)) throw new Error('--context needs a token count, e.g. --context 262144');
      opts.contextWindow = n;
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else if (!a.startsWith('-')) {
      promptParts.push(a);
    }
  }
  if (promptParts.length) opts.initialPrompt = promptParts.join(' ');
  if (theme) opts.theme = theme;
  if (opts.check && !opts.goal) throw new Error('--check belongs to --goal');
  if (opts.goal && !opts.initialPrompt) throw new Error('--goal needs an objective, e.g. lacli --goal "all tests pass"');
  // A mistyped mode must fail loudly at the command line: silently running in
  // the default posture is the one thing an approval flag must never do.
  if (opts.mode != null && !modeNamed(opts.mode)) {
    throw new Error(`unknown approval mode: ${opts.mode} (plan, ask, guarded, auto, yolo)`);
  }
  return opts;
}

export async function startApp(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(
      'lacli — zen terminal coding agent\n\n'
      + 'usage: lacli [prompt] [--continue|-c|--resume|-r [source]] [--no-resume] [--theme dark|light]\n'
      + '              [--mode plan|ask|guarded|auto|yolo] [--auto] [--yolo]\n'
      + '              [--context <tokens>] [--no-autocompact]\n'
      + '       lacli --goal "<objective>" [--check "<command>"]\n'
      + '       lacli -p "<prompt>" [--goal] [--auto]\n\n'
      + '  --goal                         work unattended until the prompt is true\n'
      + '  --check <command>              the goal is only met when this command succeeds\n'
      + '  -p, --print                    no screen: the answer goes to stdout (also reads stdin);\n'
      + '                                 exit status 0 done, 1 failed, 2 needs you\n'
      + '  -c, --continue, -r, --resume   resume latest previous session in this folder\n'
      + '                                 (LaCLI, Vibe, Claude Code, OpenCode, Goose, Aider)\n'
      + '  --resume opencode              pick a specific agent by source\n'
      + '  --no-resume                    ignore config.autoResume\n'
      + '  --mode <name>                  approval mode (also $LACLI_MODE, "mode" in config)\n'
      + '       plan                      read and inspect, never change anything\n'
      + '       ask                       confirm every tool call\n'
      + '       guarded                   default: reads free, in-folder writes free, else ask\n'
      + '       auto                      works alone in the project; asks before what leaves it\n'
      + '                                 or cannot be undone (also --auto, --yes)\n'
      + '       yolo                      never ask anything (also --yolo,\n'
      + '                                 --dangerously-skip-permissions)\n'
      + '  --context <tokens>             context window to assume (also $LACLI_CONTEXT_WINDOW,\n'
      + '                                 "contextWindow" in config); a limit the server reports\n'
      + '                                 in an error always wins over all three\n'
      + '  --autocompact, --no-autocompact\n'
      + '                                 make room before the window is full (on unless\n'
      + '                                 config "autoCompact" says otherwise)\n',
    );
    return;
  }
  const { App } = await import('./app.js');
  if (opts.headless) opts.interactive = false;
  const app = new App(opts);
  if (opts.headless) {
    let prompt = opts.initialPrompt || '';
    if (!process.stdin.isTTY) {
      let piped = '';
      for await (const part of process.stdin) piped += part;
      if (piped.trim()) prompt = prompt ? `${prompt}\n\n${piped}` : piped;
    }
    if (!prompt.trim()) throw new Error('-p needs a prompt, as an argument or on stdin');
    const { runHeadless } = await import('./headless.js');
    process.exit(await runHeadless(app, prompt, opts));
  }
  await app.start();
}
