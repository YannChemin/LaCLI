#!/usr/bin/env node
import { startApp } from '../src/app.js';

startApp(process.argv.slice(2)).catch((err) => {
  process.stderr.write(`lacli: ${err?.message ?? err}\n`);
  process.exit(1);
});