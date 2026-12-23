// ---------------------------------------------------------------------------
// Slash commands. All start with "/". Kept small on purpose — zen.
// ---------------------------------------------------------------------------

export function buildCommands(app) {
  const cmds = [
    {
      name: 'help',
      description: 'show this help',
      run: () => app.cmdHelp(),
    },
    {
      name: 'model',
      description: 'show or switch model  [/model <id>]',
      run: (args) => app.cmdModel(args),
    },
    {
      name: 'provider',
      description: 'switch provider  [/provider <name>]',
      run: (args) => app.cmdProvider(args),
    },
    {
      name: 'clear',
      description: 'clear the transcript',
      run: () => app.cmdClear(),
    },
    {
      name: 'zen',
      description: 'toggle zen mode (hide status line)',
      run: () => app.cmdZen(),
    },
    {
      name: 'theme',
      description: 'force theme: auto | dark | light',
      run: (args) => app.cmdTheme(args),
    },
    {
      name: 'compact',
      description: 'summarize and shrink conversation history',
      run: () => app.cmdCompact(),
    },
    {
      name: 'save',
      description: 'save transcript to a file',
      run: (args) => app.cmdSave(args),
    },
    {
      name: 'approve',
      description: 'toggle auto-approve of tool actions',
      run: () => app.cmdApprove(),
    },
    {
      name: 'copy',
      description: 'copy the last answer to the clipboard',
      run: () => app.cmdCopy(),
    },
    {
      name: 'mouse',
      description: 'toggle mouse capture (off = native text selection)',
      run: (args) => app.cmdMouse(args),
    },
    {
      name: 'mcp',
      description: 'list/use MCP tool servers (grassgis, debtool, geovision, xerj)',
      run: (args) => app.cmdMcp(args),
    },
    {
      name: 'sessions',
      description: 'list previous agent sessions for this folder',
      run: (args) => app.cmdSessions(args),
    },
    {
      name: 'resume',
      description: 'resume a previous session [/resume <source|id>]',
      run: (args) => app.cmdResume(args),
    },
    {
      name: 'cwd',
      description: 'show working directory',
      run: () => app.cmdCwd(),
    },
    {
      name: 'quit',
      description: 'exit lacli',
      run: () => app.quit(),
    },
  ];

  // Aliases
  const aliases = { q: 'quit', exit: 'quit', h: 'help', '?': 'help', c: 'clear', m: 'model' };
  for (const [alias, target] of Object.entries(aliases)) {
    const base = cmds.find((c) => c.name === target);
    cmds.push({ name: alias, description: `alias for /${target}`, run: base.run, hidden: true });
  }

  return cmds;
}

/** Completion source for the line editor. */
export function slashCompleter(commands) {
  return (value) => {
    if (!value.startsWith('/')) return [];
    const parts = value.slice(1).split(/\s+/);
    if (parts.length === 1) {
      const prefix = parts[0].toLowerCase();
      return commands
        .filter((c) => !c.hidden && c.name.startsWith(prefix))
        .map((c) => ({
          label: `/${c.name}`,
          insert: `/${c.name} `,
          description: c.description,
        }));
    }
    return [];
  };
}