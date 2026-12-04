import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { compareBuilds } from './compare.js';
import { validateFlow } from './flow.js';
import { runOnRce } from './rce-run.js';
import { reportMarkdown, type Report } from './report.js';

export const USAGE = `Usage:
  roku-perf-runner compare --base a.zip --head b.zip --flow flow.json [--out out] [--repeats 3]
                           [--threshold 5] [--profile-seconds 30] [--max-minutes 25]

Compares two channel builds on one Roku Cloud Emulator Run.
Environment: RCE_TOKEN, RCE_DEV_PASSWORD, RCE_DEVICE, RCE_SNAPSHOT.
Writes out/repeats.jsonl, out/report.json and out/report.md (and the job summary on GitHub).
Exit codes: 0 pass, 1 the report failed (a metric worse or missing), 2 could not compare.`;

export interface CliDeps {
  runOnRce: typeof runOnRce;
  compareBuilds: typeof compareBuilds;
  log: (line: string) => void;
}

const DEFAULTS: CliDeps = { runOnRce, compareBuilds, log: (line) => console.error(line) };

const whole = (v: string | undefined, name: string, def: number, lo: number, hi: number) => {
  if (v === undefined) return def;
  const n = Number(v);
  if (!(Number.isInteger(n) && n >= lo && n <= hi)) throw new Error(`--${name} must be a whole number ${lo}..${hi}`);
  return n;
};

/**
 * Runs the CLI and returns its exit code. `env` is read for the RCE settings, and the token and
 * password are removed from it first, so no child process (zip, Resource Monitor) inherits them.
 */
export async function main(argv: string[], env: Record<string, string | undefined> = process.env, deps: CliDeps = DEFAULTS): Promise<number> {
  const { RCE_TOKEN: token, RCE_DEV_PASSWORD: devPassword, RCE_DEVICE: device, RCE_SNAPSHOT: snapshot } = env;
  delete env.RCE_TOKEN;
  delete env.RCE_DEV_PASSWORD;
  const { log } = deps;

  let opts;
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        base: { type: 'string' },
        head: { type: 'string' },
        flow: { type: 'string' },
        out: { type: 'string', default: 'out' },
        repeats: { type: 'string' },
        threshold: { type: 'string' },
        'profile-seconds': { type: 'string' },
        'max-minutes': { type: 'string' },
        help: { type: 'boolean' },
      },
    });
    if (values.help) {
      log(USAGE);
      return 0;
    }
    if (positionals.length !== 1 || positionals[0] !== 'compare') throw new Error('the only command is compare');
    if (!values.base || !values.head || !values.flow) throw new Error('compare needs --base, --head and --flow');
    if (!token || !devPassword || !device || !snapshot) throw new Error('set RCE_TOKEN, RCE_DEV_PASSWORD, RCE_DEVICE and RCE_SNAPSHOT');
    const threshold = values.threshold === undefined ? 5 : Number(values.threshold);
    if (!(Number.isFinite(threshold) && threshold >= 0)) throw new Error('--threshold must be a number >= 0');
    opts = {
      base: readFileSync(values.base),
      head: readFileSync(values.head),
      flow: validateFlow(JSON.parse(readFileSync(values.flow, 'utf8'))),
      out: values.out as string,
      repeats: whole(values.repeats, 'repeats', 3, 1, 10),
      threshold,
      profileSeconds: whole(values['profile-seconds'], 'profile-seconds', 30, 1, 600),
      maxMinutes: whole(values['max-minutes'], 'max-minutes', 25, 3, 120),
    };
  } catch (e) {
    log(`error: ${e instanceof Error ? e.message : String(e)}\n\n${USAGE}`);
    return 2;
  }

  mkdirSync(opts.out, { recursive: true });
  let report: Report | undefined;
  const { passed, stopped } = await deps.runOnRce(
    { token, devPassword, device, snapshot, maxRuntimeS: opts.maxMinutes * 60, log },
    async ({ instance, target, startedAtMs }) => {
      ({ report } = await deps.compareBuilds({
        device: instance,
        target,
        base: opts.base,
        head: opts.head,
        flow: opts.flow,
        outDir: opts.out,
        repeats: opts.repeats,
        thresholdPct: opts.threshold,
        profileSeconds: opts.profileSeconds,
        rceStartedAtMs: startedAtMs,
        // Stop with what was measured, 2 min before the Run's cap.
        deadlineMs: startedAtMs + (opts.maxMinutes * 60 - 120) * 1000,
        onRepeat: (r) => appendFileSync(path.join(opts.out, 'repeats.jsonl'), `${JSON.stringify(r)}\n`),
        log: (event, data) => log(`${event} ${JSON.stringify(data)}`),
      }));
      const md = reportMarkdown(report);
      writeFileSync(path.join(opts.out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
      writeFileSync(path.join(opts.out, 'report.md'), md);
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `## roku-perf-runner\n\n${md}`);
      log(md);
      return true;
    },
  );
  if (!stopped || !passed || !report) return 2;
  return report.ok ? 0 : 1;
}
