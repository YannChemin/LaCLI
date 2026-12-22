import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// GNOME theme detection: LaCLI follows the running desktop, live.
//   - gsettings color-scheme ('prefer-dark' | 'prefer-light' | 'default')
//   - GTK theme name (dark variants => dark)
//   - live change notifications via gsettings monitor (GNOME session)
// Falls back to $LACLI_THEME, then TERM_PROGRAM background hints.
// ---------------------------------------------------------------------------

const DARK_HINTS = /(dark|adwaita-?dark|grayscale-?s|negative|black)/i;
const LIGHT_HINTS = /(light|adwaita(?!-dark)|default|white)/i;

function gsettingsGet(key) {
  try {
    return execFileSync('gsettings', ['get', key], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    }).trim();
  } catch {
    return null;
  }
}

function detectFromGnome() {
  const scheme = gsettingsGet('org.gnome.desktop.interface color-scheme');
  if (scheme === "'prefer-dark'" || scheme === 'prefer-dark') return 'dark';
  if (scheme === "'prefer-light'" || scheme === 'prefer-light') return 'light';

  const gtk = gsettingsGet('org.gnome.desktop.interface gtk-theme');
  if (gtk) {
    const name = gtk.replace(/'/g, '');
    if (DARK_HINTS.test(name)) return 'dark';
    if (LIGHT_HINTS.test(name) && !DARK_HINTS.test(name)) return 'light';
  }
  return null;
}

function detectFromEnv() {
  const forced = process.env.LACLI_THEME;
  if (forced === 'dark' || forced === 'light') return forced;
  // Terminal background-color hints (iTerm / VTE style) are unreliable;
  // only honor an explicit override here.
  return null;
}

/**
 * Start watching the GNOME color-scheme. Calls onChange('dark'|'light')
 * whenever the desktop theme flips. Returns a stop() function.
 */
export function watchGnomeTheme(onChange) {
  let stopped = false;
  let proc = null;

  try {
    proc = spawn(
      'gsettings',
      ['monitor', 'org.gnome.desktop.interface', 'color-scheme'],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
  } catch {
    // gsettings monitor unavailable (no GNOME session): poll instead.
    proc = null;
  }

  if (proc && proc.stdout) {
    let buffer = '';
    proc.stdout.on('data', (chunk) => {
      if (stopped) return;
      buffer += chunk.toString();
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        const mode = detectFromGnome();
        if (mode) onChange(mode);
      }
    });
    proc.stdout.on('end', () => { stopped = true; });
    proc.on('error', () => { stopped = true; });
  }

  // Polling fallback keeps light/dark sync alive even without monitor events
  // (e.g. GTK theme rename rather than color-scheme change).
  let last = detectFromGnome() ?? detectFromEnv();
  const timer = setInterval(() => {
    if (stopped) return;
    const mode = detectFromGnome() ?? detectFromEnv();
    if (mode && mode !== last) {
      last = mode;
      onChange(mode);
    }
  }, 3000);
  timer.unref?.();

  return () => {
    stopped = true;
    clearInterval(timer);
    try { proc?.kill?.(); } catch { /* ignore */ }
  };
}

export function detectTheme() {
  return detectFromGnome() ?? detectFromEnv() ?? 'dark';
}

// ---------------------------------------------------------------------------
// Palettes: derived from the GNOME Adwaita spirit — calm, low-chrome,
// truecolor. Dark mirrors Gridline-Dark; light mirrors Adwaita light.
// ---------------------------------------------------------------------------

export const PALETTES = {
  dark: {
    name: 'dark',
    bg: '#21232b',          // gridline-ish slate
    fg: '#e3e4e8',
    dim: '#8b8f9c',
    accent: '#78a6f7',      // Adwaita blue
    accent2: '#b8d470',     // gentle green
    warn: '#f6d32d',
    err: '#f66151',
    userBg: '#2c2f3a',
    toolBg: '#262933',
    border: '#3a3e4b',
    cursor: '#e3e4e8',
    selection: '#3d4559',
  },
  light: {
    name: 'light',
    bg: '#fafafb',
    fg: '#24262b',
    dim: '#6f727c',
    accent: '#1c71d8',
    accent2: '#2ec27e',
    warn: '#e5a50a',
    err: '#c01c28',
    userBg: '#ededf0',
    toolBg: '#f2f2f5',
    border: '#d6d6db',
    cursor: '#24262b',
    selection: '#d6e3f7',
  },
};

export function themeFor(mode) {
  return PALETTES[mode] ? PALETTES[mode] : PALETTES.dark;
}

// Truecolor helpers ---------------------------------------------------------

export function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

/** Blend two hex colors, t=0 -> a, t=1 -> b. */
export function mix(a, b, t) {
  const [ar, ag, ab] = hexToRgb(a);
  const [br, bg, bb] = hexToRgb(b);
  const r = Math.round(ar + (br - ar) * t);
  const g = Math.round(ag + (bg - ag) * t);
  const bl = Math.round(ab + (bb - ab) * t);
  return `#${[r, g, bl].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** Truecolor background for a run of text. */
export function bg(hex) {
  return `\x1b[48;2;${hexToRgb(hex).join(';')}m`;
}

/** Truecolor foreground. */
export function fg(hex) {
  return `\x1b[38;2;${hexToRgb(hex).join(';')}m`;
}

export const RESET = '\x1b[0m';
export const BOLD = '\x1b[1m';
export const DIM = '\x1b[2m';
export const ITALIC = '\x1b[3m';
export const INVERSE = '\x1b[7m';

/** Paint text with a palette role. */
export function paint(role, text, palette, opts = {}) {
  const color = palette[role] ?? palette.fg;
  let s = fg(color);
  if (opts.bold) s += BOLD;
  if (opts.dim) s += DIM;
  if (opts.italic) s += ITALIC;
  if (opts.bg) s += bg(opts.bg);
  return s + text + RESET;
}

// ---------------------------------------------------------------------------
// Config: ~/.config/lacli/config.json (JSON, comments stripped)
// ---------------------------------------------------------------------------

export const CONFIG_DIR = process.env.XDG_CONFIG_HOME
  ? join(process.env.XDG_CONFIG_HOME, 'lacli')
  : join(homedir(), '.config', 'lacli');

export const CONFIG_PATH = join(CONFIG_DIR, 'config.json');

export function loadConfigFile() {
  try {
    if (!existsSync(CONFIG_PATH)) return {};
    const raw = readFileSync(CONFIG_PATH, 'utf8');
    // strip // line comments for friendliness
    const cleaned = raw.replace(/^\s*\/\/.*$/gm, '');
    return JSON.parse(cleaned);
  } catch {
    return {};
  }
}

export function saveConfigFile(cfg) {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}