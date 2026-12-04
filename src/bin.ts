#!/usr/bin/env node
import { main } from './cli.js';
import { errorText } from './errors.js';

// A stray error outside the Run's own handlers (before the device lookup, after the Run) means the
// comparison can't be trusted: exit 2, never 1 ("the report failed") or 0.
for (const event of ['uncaughtException', 'unhandledRejection']) {
  process.on(event, (e) => {
    console.error(`${event}: ${errorText(e)}`); // one line: device text can't start a workflow command
    process.exitCode = 2;
  });
}

// A higher code set by a stray error during the Run's stop must not be lowered.
const code = await main(process.argv.slice(2)).catch((e: unknown) => {
  console.error(`error: ${errorText(e)}`);
  return 2;
});
process.exitCode = Math.max(code, Number(process.exitCode ?? 0));
