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
function gsettingsGetAny(schema, key) {
  return gsettingsGet(`${schema} ${key}`);
}

function readGnomeSetting(schema, key) {
  try {
    return execFileSync('gsettings', ['get', schema, key], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    }).trim();
  } catch {
    return null;
  }
}

function unquote(s) {
  if (!s) return s;
  const t = s.trim();
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) return t.slice(1, -1);
  return t;
}

function gtkThemeName() {
  return unquote(readGnomeSetting('org.gnome.desktop.interface', 'gtk-theme')) || null;
}

function gnomeAccent() {
  return unquote(readGnomeSetting('org.gnome.desktop.interface', 'accent-color')) || null;
}

function monospaceFont() {
  return unquote(readGnomeSetting('org.gnome.desktop.interface', 'monospace-font-name')) || null;
}

function themeFingerprint() {
  return [detectFromGnome() ?? detectFromEnv() ?? 'dark', gtkThemeName() || '', gnomeAccent() || ''].join('|');
}

function parseHexColor(v) {
  if (!v) return null;
  const s = v.trim();
  const m = s.match(/^#([0-9a-fA-F]{3,8})$/);
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  if (h.length === 8) h = h.slice(0, 6); // drop alpha
  if (h.length !== 6) return null;
  return '#' + h.toLowerCase();
}

function parseRgbColor(v) {
  if (!v) return null;
  const s = v.trim();
  const m = s.match(/^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)/i);
  if (!m) return null;
  const to = (x) => {
    const n = Number(x);
    const v = n <= 1 ? Math.round(n * 255) : Math.round(n);
    return Math.max(0, Math.min(255, v));
  };
  const [r, g, b] = [to(m[1]), to(m[2]), to(m[3])];
  return '#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('');
}

function parseColorValue(v, colors, depth = 0) {
  if (!v || depth > 5) return null;
  const s = v.trim().replace(/;$/, '').trim();
  const hex = parseHexColor(s);
  if (hex) return hex;
  const rgb = parseRgbColor(s);
  if (rgb) return rgb;
  // @name reference
  const ref = s.match(/^@([a-zA-Z0-9_#-]+)$/);
  if (ref && colors[ref[1]]) return parseColorValue(colors[ref[1]], colors, depth + 1);
  // mix/lighten/darken/alpha are common; handle a simple "mix(a,b,t)" not needed.
  // gtk alpha(@color,0.5) / shade() — fallback: extract first @ref or #hex inside.
  const innerRef = s.match(/@([a-zA-Z0-9_#-]+)/);
  if (innerRef && colors[innerRef[1]]) return parseColorValue(colors[innerRef[1]], colors, depth + 1);
  const innerHex = s.match(/#([0-9a-fA-F]{6})/);
  if (innerHex) return '#' + innerHex[1].toLowerCase();
  return null;
}

function readGtkColors(name, mode) {
  if (!name) return {};
  const dirs = [
    join(homedir(), '.themes', name),
    join(homedir(), '.local', 'share', 'themes', name),
    join('/usr/share/themes', name),
    join('/usr/local/share/themes', name),
  ];
  const files = [];
  for (const d of dirs) {
    // prefer gtk-4.0 then gtk-3.0; prefer dark variant files when dark
    const variants = mode === 'dark'
      ? ['gtk-dark.css', 'gtk.css']
      : ['gtk.css', 'gtk-dark.css'];
    for (const v of ['gtk-4.0', 'gtk-3.0']) {
      for (const f of variants) files.push(join(d, v, f));
    }
  }
  const colors = {};
  for (const file of files) {
    let css;
    try { css = readFileSync(file, 'utf8'); } catch { continue; }
    // @define-color name value;
    const re = /@define-color\s+([a-zA-Z0-9_#-]+)\s+([^;]+);/g;
    let m;
    while ((m = re.exec(css))) {
      if (!(m[1] in colors)) colors[m[1]] = m[2].trim();
    }
    // libadwaita named colors also appear as @define-color accent_bg_color ...
    // stop after first file that yielded useful colors
    if (Object.keys(colors).length > 10) break;
  }
  // resolve
  const resolved = {};
  for (const [k, v] of Object.entries(colors)) {
    const c = parseColorValue(v, colors);
    if (c) resolved[k] = c;
  }
  return resolved;
}

function relLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a, b) {
  const L1 = relLuminance(a);
  const L2 = relLuminance(b);
  const hi = Math.max(L1, L2), lo = Math.min(L1, L2);
  return (hi + 0.05) / (lo + 0.05);
}

function ensureContrast(color, bg, min = 3) {
  if (contrastRatio(color, bg) >= min) return color;
  // move toward white or black depending on bg
  const toward = relLuminance(bg) < 0.5 ? '#ffffff' : '#000000';
  for (let t = 0.2; t <= 1.0; t += 0.1) {
    const c = mix(color, toward, t);
    if (contrastRatio(c, bg) >= min) return c;
  }
  return toward;
}

const ACCENT_FALLBACK = {
  blue: '#3584e4', teal: '#2190a4', green: '#3a944a', yellow: '#c88800',
  orange: '#ed5b00', red: '#e62d42', pink: '#d56199', purple: '#9141ac',
  slate: '#6f8396',
};

function pickAccent(colors, mode, bg) {
  const candidates = [
    colors.accent_color,
    colors.accent_bg_color,
    colors.theme_selected_bg_color,
    colors['@accent_bg_color'],
  ].filter(Boolean);
  let accent = candidates[0];
  if (!accent) {
    const a = gnomeAccent();
    accent = a && ACCENT_FALLBACK[a] ? ACCENT_FALLBACK[a] : (mode === 'dark' ? '#78a6f7' : '#1c71d8');
  }
  return ensureContrast(accent, bg, 2.2);
}

function pickAccent2(colors, mode, bg) {
  const cand = colors.success_color || colors.success_bg_color;
  if (cand) return ensureContrast(cand, bg, 2.2);
  return mode === 'dark' ? '#b8d470' : '#2ec27e';
}

let _paletteCache = { key: null, palette: null };

export function paletteFromGnome(mode) {
  const name = gtkThemeName();
  const accentName = gnomeAccent();
  const key = `${mode}|${name || ''}|${accentName || ''}`;
  if (_paletteCache.key === key && _paletteCache.palette) return _paletteCache.palette;

  const colors = readGtkColors(name, mode);
  // If we couldn't read theme colors, fall back to built-in palette.
  const base = PALETTES[mode] || PALETTES.dark;
  if (!colors.theme_bg_color && !colors.window_bg_color && !colors.theme_fg_color) {
    // Still apply accent-color if present.
    const p = { ...base };
    const ac = pickAccent({}, mode, p.bg);
    p.accent = ac;
    p.cursor = p.fg;
    _paletteCache = { key, palette: p };
    return p;
  }

  const bgC = colors.window_bg_color || colors.theme_bg_color || colors.view_bg_color || base.bg;
  const fgC = colors.window_fg_color || colors.theme_fg_color || colors.view_fg_color || base.fg;
  const baseBg = colors.view_bg_color || colors.theme_base_color || bgC;
  const dim = colors.theme_unfocused_fg_color
    ? ensureContrast(colors.theme_unfocused_fg_color, bgC, 1.5)
    : mix(fgC, bgC, 0.45);
  const accent = pickAccent(colors, mode, bgC);
  const accent2 = pickAccent2(colors, mode, bgC);
  const warn = ensureContrast(colors.warning_color || base.warn, bgC, 2);
  const err = ensureContrast(colors.error_color || base.err, bgC, 2);
  const border = colors.borders || colors.unfocused_borders || mix(fgC, bgC, 0.18);
  const selection = colors.theme_selected_bg_color
    ? mix(colors.theme_selected_bg_color, bgC, mode === 'dark' ? 0.65 : 0.75)
    : base.selection;
  const userBg = mix(accent, bgC, mode === 'dark' ? 0.88 : 0.90);
  const toolBg = mix(fgC, bgC, mode === 'dark' ? 0.93 : 0.96);

  const palette = {
    name: mode,
    bg: bgC,
    fg: fgC,
    dim,
    accent,
    accent2,
    warn,
    err,
    userBg,
    toolBg,
    border,
    cursor: fgC,
    selection,
    gtkTheme: name || '',
    accentName: accentName || '',
    monospaceFont: monospaceFont() || '',
  };
  _paletteCache = { key, palette };
  return palette;
}

export function watchGnomeTheme(onChange) {
  let stopped = false;
  let proc = null;

  try {
    proc = spawn(
      'gsettings',
      ['monitor', 'org.gnome.desktop.interface'],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
  } catch {
    proc = null;
  }

  const emit = () => {
    if (stopped) return;
    const mode = detectFromGnome() ?? detectFromEnv();
    if (mode) onChange(mode);
  };

  if (proc && proc.stdout) {
    let buffer = '';
    proc.stdout.on('data', (chunk) => {
      if (stopped) return;
      buffer += chunk.toString();
      let idx;
      while ((idx = buffer.indexOf('\\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        // react to color-scheme, accent-color, gtk-theme changes
        if (/color-scheme|accent-color|gtk-theme|monospace-font/.test(line)) emit();
      }
    });
    proc.on('error', () => { /* poll will carry on */ });
  }

  // Polling fallback also catches changes monitor misses (and is the only
  // mechanism when gsettings monitor is unavailable).
  let last = themeFingerprint();
  const timer = setInterval(() => {
    if (stopped) return;
    const fp = themeFingerprint();
    if (fp !== last) {
      last = fp;
      const mode = detectFromGnome() ?? detectFromEnv();
      if (mode) onChange(mode);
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

// Remembered "always allow" approvals live beside the hand-written config, in a
// file the program owns (goose keeps permission.yaml separate for the same
// reason: a machine-written grant list must never clobber a user's settings).
export const PERMISSIONS_PATH = join(CONFIG_DIR, 'permissions.json');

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