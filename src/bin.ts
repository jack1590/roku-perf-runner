#!/usr/bin/env node
import { main } from './cli.js';

// A higher code set by a stray error during the Run's stop must not be lowered.
const code = await main(process.argv.slice(2)).catch((e: unknown) => {
  console.error(e);
  return 2;
});
process.exitCode = Math.max(code, Number(process.exitCode ?? 0));
