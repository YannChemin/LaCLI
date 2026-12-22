#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Resolve the app entry: repository layout (../src) first, then the
// Debian install layout (/usr/lib/lacli/src).
const here = dirname(fileURLToPath(import.meta.url));
const candidates = [
  join(here, '..', 'src', 'app.js'),          // repo: bin/ + src/
  join(here, '..', 'lib', 'lacli', 'src', 'app.js'), // staged/extracted tree
  '/usr/lib/lacli/src/app.js',                // Debian install
];
const entry = candidates.find((p) => existsSync(p));
if (!entry) {
  process.stderr.write('lacli: cannot find src/app.js (install broken?)\n');
  process.exit(1);
}

const { startApp } = await import(entry);

startApp(process.argv.slice(2)).catch((err) => {
  process.stderr.write(`lacli: ${err?.message ?? err}\n`);
  process.exit(1);
});