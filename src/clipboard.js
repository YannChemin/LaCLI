// ---------------------------------------------------------------------------
// Clipboard helper (best-effort, no dependencies).
// Tries host clipboard commands (GNOME/Wayland/X11), then OSC 52.
// ---------------------------------------------------------------------------

import { spawnSync } from 'node:child_process';

function has(cmd) {
  try {
    const r = spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' });
    return r.status === 0;
  } catch { return false; }
}

function run(cmd, args, input) {
  try {
    const r = spawnSync(cmd, args, { input, encoding: 'utf8', timeout: 2000, stdio: ['pipe', 'ignore', 'ignore'] });
    return r.status === 0;
  } catch { return false; }
}

/** Copy text to the system clipboard. Returns { ok, via } */
export function copyToClipboard(text) {
  const s = String(text ?? '').replaceAll('\0', '');
  if (!s) return { ok: false, via: 'empty' };

  // Wayland (GNOME default on modern systems)
  if (process.env.WAYLAND_DISPLAY && has('wl-copy')) {
    if (run('wl-copy', [], s)) return { ok: true, via: 'wl-copy' };
  }
  // X11
  if (process.env.DISPLAY && has('xclip')) {
    if (run('xclip', ['-selection', 'clipboard'], s)) return { ok: true, via: 'xclip' };
  }
  if (process.env.DISPLAY && has('xsel')) {
    if (run('xsel', ['--clipboard', '--input'], s)) return { ok: true, via: 'xsel' };
  }
  // Try wl-copy even without WAYLAND_DISPLAY env in some sessions
  if (has('wl-copy')) {
    if (run('wl-copy', [], s)) return { ok: true, via: 'wl-copy' };
  }

  // OSC 52 fallback (works in many terminals, including VTE/GNOME Terminal)
  try {
    const b64 = Buffer.from(s, 'utf8').toString('base64');
    // Wrap for large payloads? OSC52; most terminals accept reasonably large.
    const osc = `\x1b]52;c;${b64}\x07`;
    process.stdout.write(osc);
    return { ok: true, via: 'osc52' };
  } catch {
    return { ok: false, via: 'none' };
  }
}
