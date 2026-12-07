import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { BSPROF_METRICS, channelVariants, compareBuilds, defaultReportOnly, typicalTryMs, warmUpAllowanceMs } from './compare.js';
import { errorText } from './errors.js';
import { startMetrics, validateFlow, type Flow } from './flow.js';
import { RRM_PANEL_METRICS } from './metrics.js';
import { runOnRce } from './rce-run.js';
import { reportMarkdown, type Report } from './report.js';

export const USAGE = `Usage:
  roku-perf-runner compare --base a.zip --head b.zip --flow flow.json [--out out] [--repeats 3]
                           [--threshold 5] [--profile-seconds 30] [--max-minutes 25]
                           [--report-only metric,metric]

Compares two channel builds on one Roku Cloud Emulator Run. --profile-seconds 0 skips the profiler.
--report-only shows these metrics without a verdict, next to the ones that never get one by default.
Environment: RCE_TOKEN, RCE_DEV_PASSWORD, RCE_DEVICE, RCE_SNAPSHOT.
Writes out/repeats.jsonl, out/report.json and out/report.md (and the job summary on GitHub).
Exit codes: 0 pass, 1 the report failed (a metric worse or missing), 2 could not compare,
130 or 143 cancelled (SIGINT or SIGTERM; the Run is stopped first).`;

export interface CliDeps {
  runOnRce: typeof runOnRce;
  compareBuilds: typeof compareBuilds;
  /** Progress and errors (stderr by default). */
  log: (line: string) => void;
  /** What the user asked to see, such as --help (stdout by default). */
  print: (text: string) => void;
}

const DEFAULTS: CliDeps = { runOnRce, compareBuilds, log: (line) => console.error(line), print: (text) => console.log(text) };

/**
 * Reads at most `max` bytes of a regular file the caller names: a wrong path (a FIFO, a device, a
 * file that grows) must not fill memory.
 */
const readCapped = (p: string, max: number, name: string) => {
  const fd = openSync(p, 'r');
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${name} is not a regular file`);
    if (st.size > max) throw new Error(`${name} is over ${max} bytes`);
    // One byte more than the size says: if it fills, the file grew while we read it.
    const buf = Buffer.alloc(st.size + 1);
    let n = 0;
    for (let got; n < buf.length && (got = readSync(fd, buf, n, buf.length - n, null)) > 0; ) n += got;
    if (n > st.size) throw new Error(`${name} changed while it was read`);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
};

const whole = (v: string | undefined, name: string, def: number, lo: number, hi: number) => {
  if (v === undefined) return def;
  // Digits only: Number() would also take 0x3, 1e0 and padded values.
  const n = /^\d{1,6}$/.test(v) ? Number(v) : Number.NaN;
  if (!(Number.isInteger(n) && n >= lo && n <= hi)) throw new Error(`--${name} must be a whole number ${lo}..${hi}`);
  return n;
};

/** The default report-only metrics and the listed ones. A name this comparison won't have fails here, not after a billed Run. */
const withReportOnly = (list: string, flow: Flow, profileSeconds: number) => {
  const known = new Set([...Object.values(RRM_PANEL_METRICS).flat(), ...(profileSeconds > 0 ? BSPROF_METRICS : []), ...startMetrics(flow)]);
  const names = list.split(',');
  for (const n of names) if (!known.has(n)) throw new Error(`--report-only: this comparison has no metric ${JSON.stringify(n.slice(0, 64))}`);
  const all = { ...Object.fromEntries(names.map((n) => [n, 'listed in --report-only'])), ...defaultReportOnly(flow) };
  if ([...known].every((n) => Object.hasOwn(all, n))) throw new Error('--report-only leaves no metric with a verdict');
  return all;
};

/**
 * Runs the CLI and returns its exit code. `env` is read for the RCE settings. The token and password
 * are removed from `env` and from `process.env` first: child processes (Resource Monitor) start with
 * `process.env`, and the token reaches Resource Monitor through the capture target instead.
 */
export async function main(argv: string[], env: Record<string, string | undefined> = process.env, deps: CliDeps = DEFAULTS): Promise<number> {
  const { RCE_TOKEN: token, RCE_DEV_PASSWORD: devPassword, RCE_DEVICE: device, RCE_SNAPSHOT: snapshot } = env;
  for (const e of [env, process.env]) {
    delete e.RCE_TOKEN;
    delete e.RCE_DEV_PASSWORD;
  }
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
        'report-only': { type: 'string', multiple: true },
        help: { type: 'boolean' },
      },
    });
    if (values.help) {
      deps.print(USAGE);
      return 0;
    }
    if (positionals.length !== 1 || positionals[0] !== 'compare') throw new Error('the only command is compare');
    if (!values.base || !values.head || !values.flow) throw new Error('compare needs --base, --head and --flow');
    if (!token || !devPassword || !device || !snapshot) throw new Error('set RCE_TOKEN, RCE_DEV_PASSWORD, RCE_DEVICE and RCE_SNAPSHOT');
    const threshold = values.threshold === undefined ? 5 : /^\d{1,6}(\.\d{1,6})?$/.test(values.threshold) ? Number(values.threshold) : Number.NaN;
    if (!(Number.isFinite(threshold) && threshold >= 0)) throw new Error('--threshold must be a number >= 0');
    opts = {
      base: readCapped(values.base, 64 * 1024 * 1024, '--base'),
      head: readCapped(values.head, 64 * 1024 * 1024, '--head'),
      flow: validateFlow(JSON.parse(readCapped(values.flow, 1024 * 1024, '--flow').toString('utf8'))),
      out: values.out as string,
      repeats: whole(values.repeats, 'repeats', 3, 1, 10),
      threshold,
      profileSeconds: whole(values['profile-seconds'], 'profile-seconds', 30, 0, 600),
      // The range floor; the real minimum for the given profile is the check below (about 13 min by default).
      maxMinutes: whole(values['max-minutes'], 'max-minutes', 25, 10, 120),
    };
    const reportOnly = values['report-only'] === undefined ? undefined : withReportOnly(values['report-only'].join(','), opts.flow, opts.profileSeconds);
    opts = { ...opts, reportOnly };
    // At least one repeat of both builds must fit the Run: about 2 min to boot, the warm-up (one
    // stalled launch and a relaunch), two builds and repeats (`typicalTryMs`), and the 2 min margin.
    const needS = 120 + (warmUpAllowanceMs() + 2 * typicalTryMs(opts.profileSeconds)) / 1000 + 120;
    if (needS > opts.maxMinutes * 60) throw new Error(`--max-minutes ${opts.maxMinutes} is too short for one repeat with --profile-seconds ${opts.profileSeconds} (needs about ${Math.ceil(needS / 60)} min)`);
    // A wrong artifact must fail here, not after a billed Run has booted.
    channelVariants(opts.base);
    channelVariants(opts.head);
  } catch (e) {
    log(`error: ${errorText(e)}\n\n${USAGE}`);
    return 2;
  }

  let report: Report | undefined;
  let result: { passed: boolean; stopped: boolean };
  try {
    mkdirSync(opts.out, { recursive: true });
    // Files from an earlier run must not be read or uploaded as this one's.
    for (const f of ['repeats.jsonl', 'report.json', 'report.md']) rmSync(path.join(opts.out, f), { force: true });
    result = await deps.runOnRce(
      { token, devPassword, device, snapshot, maxRuntimeS: opts.maxMinutes * 60, log, errorExitCode: 2 },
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
          reportOnly: opts.reportOnly,
          rceStartedAtMs: startedAtMs,
          // Stop with what was measured, 2 min before the Run's cap.
          deadlineMs: startedAtMs + (opts.maxMinutes * 60 - 120) * 1000,
          onRepeat: (r) => appendFileSync(path.join(opts.out, 'repeats.jsonl'), `${JSON.stringify(r)}\n`),
          log: (event, data) => log(`${event} ${JSON.stringify(data)}`),
        }));
        const md = reportMarkdown(report);
        writeFileSync(path.join(opts.out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
        writeFileSync(path.join(opts.out, 'report.md'), md);
        if (env.GITHUB_STEP_SUMMARY) {
          try {
            appendFileSync(env.GITHUB_STEP_SUMMARY, `## roku-perf-runner\n\n${md}`);
          } catch (e) {
            log(`could not write the job summary: ${errorText(e)}`);
          }
        }
        log(md);
        return true;
      },
    );
  } catch (e) {
    // Before or around the Run (the output folder, the device or Snapshot lookup): nothing was compared.
    log(`error: ${errorText(e)}`);
    return 2;
  }
  const { passed, stopped } = result;
  if (!stopped || !passed || !report) return 2;
  return report.ok ? 0 : 1;
}
