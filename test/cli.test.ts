import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { main, type CliDeps } from '../src/cli.js';
import { RRM_PANEL_METRICS } from '../src/metrics.js';
import { buildReport } from '../src/report.js';
import { RunnerError } from '../src/errors.js';

const pass = buildReport({ base: [{ metrics: { a: 1 } }], head: [{ metrics: { a: 1 } }], thresholdPct: 5 });
const fail = buildReport({ base: [{ metrics: { a: 1 } }], head: [{ metrics: { a: 9 } }], thresholdPct: 5 });

function setup(over: { report?: typeof pass; throws?: Error; stopped?: boolean } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'rpr-cli-'));
  const channel = Buffer.from(zipSync({ manifest: strToU8('title=x\n') }));
  writeFileSync(path.join(dir, 'a.zip'), channel);
  writeFileSync(path.join(dir, 'b.zip'), channel);
  writeFileSync(path.join(dir, 'flow.json'), JSON.stringify({ name: 'browse', steps: [{ press: 'Down' }] }));
  const env: Record<string, string | undefined> = { RCE_TOKEN: 'tok-secret', RCE_DEV_PASSWORD: 'pw-secret', RCE_DEVICE: 'perf', RCE_SNAPSHOT: 'snap' };
  const lines: string[] = [];
  const seen: { runOpts?: unknown; compareOpts?: Record<string, unknown> } = {};
  const deps: CliDeps = {
    log: (l) => void lines.push(l),
    print: (l) => void lines.push(`stdout: ${l}`),
    runOnRce: async (o, body) => {
      seen.runOpts = o;
      assert.equal(o.errorExitCode, 2, 'a stray error must not exit 1 (report failed)');
      try {
        const passed = await body({ instance: {} as never, target: { instanceUrl: 'https://i', token: o.token }, startedAtMs: 1_000_000 });
        return { passed, stopped: over.stopped ?? true };
      } catch {
        return { passed: false, stopped: over.stopped ?? true };
      }
    },
    compareBuilds: async (o) => {
      seen.compareOpts = o as never;
      if (over.throws) throw over.throws;
      o.onRepeat?.({ build: 'base', repeat: 1 } as never);
      return { report: over.report ?? pass, repeats: [] };
    },
  };
  const args = (...extra: string[]) => ['compare', '--base', path.join(dir, 'a.zip'), '--head', path.join(dir, 'b.zip'), '--flow', path.join(dir, 'flow.json'), '--out', path.join(dir, 'out'), ...extra];
  return { dir, env, lines, seen, deps, args };
}

test('cli: a passing comparison exits 0 and writes the report, the repeats and nothing secret', async () => {
  const s = setup();
  assert.equal(await main(s.args('--repeats', '2', '--threshold', '3', '--max-minutes', '20'), s.env, s.deps), 0);
  const out = path.join(s.dir, 'out');
  assert.ok(existsSync(path.join(out, 'report.json')) && existsSync(path.join(out, 'report.md')));
  assert.equal(readFileSync(path.join(out, 'repeats.jsonl'), 'utf8').trim().split('\n').length, 1);
  assert.equal(s.seen.compareOpts?.repeats, 2);
  assert.equal(s.seen.compareOpts?.thresholdPct, 3);
  assert.equal(s.seen.compareOpts?.deadlineMs, 1_000_000 + (20 * 60 - 120) * 1000);
  assert.equal((s.seen.runOpts as { maxRuntimeS: number }).maxRuntimeS, 1200);
  // The secrets leave the environment before anything else runs, and never reach a file or the log.
  assert.equal(s.env.RCE_TOKEN, undefined);
  assert.equal(s.env.RCE_DEV_PASSWORD, undefined);
  for (const f of ['report.json', 'report.md', 'repeats.jsonl']) assert.ok(!readFileSync(path.join(out, f), 'utf8').includes('secret'), f);
  assert.ok(s.lines.every((l) => !l.includes('secret')));
});

test('cli: a failing report exits 1; an error or an unconfirmed stop exits 2', async () => {
  const f = setup({ report: fail });
  assert.equal(await main(f.args(), f.env, f.deps), 1);
  const e = setup({ throws: new RunnerError('scene_timeout', 'no scene') });
  assert.equal(await main(e.args(), e.env, e.deps), 2);
  const b = setup({ stopped: false });
  assert.equal(await main(b.args(), b.env, b.deps), 2);
});

test('cli: bad arguments exit 2 before any Run', async () => {
  const cases: [string[], Record<string, string | undefined>?][] = [
    [[]],
    [['deploy']],
    [['compare', '--base', 'x.zip']],
    [['compare', '--bogus']],
  ];
  const s = setup();
  cases.push([s.args('--repeats', 'two')], [s.args('--repeats', '0x3')], [s.args('--repeats', '1e0')], [s.args('--max-minutes', ' 12 ')], [s.args('--max-minutes', '0')], [s.args('--max-minutes', '9')], [s.args('--max-minutes', '10')], [s.args('--max-minutes', '12')], [s.args('--max-minutes', '10', '--profile-seconds', '600')], [s.args(), { ...s.env, RCE_TOKEN: undefined }]);
  for (const [argv, env] of cases) {
    let ran = false;
    const deps = { ...s.deps, runOnRce: async () => { ran = true; return { passed: true, stopped: true }; } };
    assert.equal(await main(argv, env ?? { ...s.env }, deps), 2, argv.join(' '));
    assert.equal(ran, false, argv.join(' '));
  }
  const badFlow = setup();
  writeFileSync(path.join(badFlow.dir, 'flow.json'), '{"name": "x", "steps": []}');
  assert.equal(await main(badFlow.args(), badFlow.env, badFlow.deps), 2);
});

test('cli: --help prints the usage and exits 0', async () => {
  const s = setup();
  assert.equal(await main(['--help'], s.env, s.deps), 0);
  assert.ok(s.lines.some((l) => /^stdout: [\s\S]*roku-perf-runner compare --base/.test(l)));
});

test('cli: a failure before the Run, or an --out that is a file, exits 2', async () => {
  const s = setup();
  const deps = { ...s.deps, runOnRce: async () => { throw new Error('Snapshot snap of perf is missing or not ready.'); } };
  assert.equal(await main(s.args(), s.env, deps), 2);
  const f = setup();
  writeFileSync(path.join(f.dir, 'out'), 'a file');
  assert.equal(await main(f.args(), f.env, f.deps), 2);
});

test('cli: old files in --out are removed first; the job summary is written, and a summary that fails is only logged', async () => {
  const s = setup({ stopped: true });
  const out = path.join(s.dir, 'out');
  mkdirSync(out);
  writeFileSync(path.join(out, 'repeats.jsonl'), '{"old":1}\n');
  writeFileSync(path.join(out, 'report.md'), 'old');
  s.env.GITHUB_STEP_SUMMARY = path.join(s.dir, 'summary.md');
  assert.equal(await main(s.args(), s.env, s.deps), 0);
  assert.equal(readFileSync(path.join(out, 'repeats.jsonl'), 'utf8').trim().split('\n').length, 1);
  assert.match(readFileSync(path.join(s.dir, 'summary.md'), 'utf8'), /roku-perf-runner/);
  const t = setup();
  t.env.GITHUB_STEP_SUMMARY = t.dir; // a folder: the write fails
  assert.equal(await main(t.args(), t.env, t.deps), 0);
  assert.ok(t.lines.some((l) => /could not write the job summary/.test(l)));
});

test('cli: a blank or odd --threshold is refused', async () => {
  for (const v of ['', ' ', '0x5', '1e1', ' 5']) {
    const s = setup();
    assert.equal(await main(s.args('--threshold', v), s.env, s.deps), 2);
  }
});

test('bin: exits 2 on bad arguments and on a missing environment', () => {
  const bin = fileURLToPath(new URL('../src/bin.js', import.meta.url));
  const env = { PATH: process.env.PATH ?? '' };
  assert.equal(spawnSync(process.execPath, [bin, 'compare'], { env }).status, 2);
  assert.equal(spawnSync(process.execPath, [bin, 'compare', '--base', 'a', '--head', 'b', '--flow', 'c'], { env }).status, 2);
  // A stray error outside the Run's handlers (here a timer that throws) exits 2, even after --help.
  const stray = spawnSync(process.execPath, ['--import', 'data:text/javascript,setTimeout(() => { throw new Error("stray") }, 0)', bin, '--help'], { env });
  assert.equal(stray.status, 2);
  const help = spawnSync(process.execPath, [bin, '--help'], { env, encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /roku-perf-runner compare/);
});

test('cli: a channel that is not a valid zip exits 2 before any Run', async () => {
  const s = setup();
  writeFileSync(path.join(s.dir, 'b.zip'), 'not a zip');
  let ran = false;
  const deps = { ...s.deps, runOnRce: async () => { ran = true; return { passed: true, stopped: true }; } };
  assert.equal(await main(s.args(), s.env, deps), 2);
  assert.equal(ran, false);
});

test('cli: an oversized flow file is refused before it is read', async () => {
  const s = setup();
  writeFileSync(path.join(s.dir, 'flow.json'), '');
  truncateSync(path.join(s.dir, 'flow.json'), 1024 * 1024 + 1); // sparse
  assert.equal(await main(s.args(), s.env, s.deps), 2);
  assert.ok(s.lines.some((l) => /--flow is over/.test(l)));
});

test('cli: a path that is not a regular file is refused before any Run', async () => {
  const s = setup();
  const args = s.args();
  args[args.indexOf('--flow') + 1] = s.dir; // a folder
  assert.equal(await main(args, s.env, s.deps), 2);
});

test('cli: removes the secrets from process.env too, so no child process inherits them', async () => {
  const s = setup();
  const saved = { t: process.env.RCE_TOKEN, p: process.env.RCE_DEV_PASSWORD };
  try {
    process.env.RCE_TOKEN = 'tok-secret';
    process.env.RCE_DEV_PASSWORD = 'pw-secret';
    assert.equal(await main(s.args(), s.env, s.deps), 0);
    assert.equal(process.env.RCE_TOKEN, undefined);
    assert.equal(process.env.RCE_DEV_PASSWORD, undefined);
  } finally {
    for (const [k, v] of [['RCE_TOKEN', saved.t], ['RCE_DEV_PASSWORD', saved.p]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('cli: the smallest Run it accepts with the defaults is 13 min', async () => {
  const s = setup();
  assert.equal(await main(s.args('--max-minutes', '13'), s.env, s.deps), 0);
  assert.equal((s.seen.runOpts as { maxRuntimeS: number }).maxRuntimeS, 13 * 60);
});

test('cli: --profile-seconds 0 skips the profiler and needs a shorter Run; a negative one is refused', async () => {
  const s = setup();
  assert.equal(await main(s.args('--profile-seconds', '0', '--max-minutes', '12'), s.env, s.deps), 0, s.lines.join('\n')); // 12 is too short with a profile
  assert.equal(s.seen.compareOpts?.profileSeconds, 0);
  const bad = setup();
  assert.equal(await main(bad.args('--profile-seconds=-1'), bad.env, bad.deps), 2);
  assert.equal(bad.seen.runOpts, undefined);
});

test('cli: --report-only adds metrics to the defaults, and refuses a name the comparison would not have', async () => {
  const s = setup();
  writeFileSync(path.join(s.dir, 'flow.json'), JSON.stringify({ name: 'vod', steps: [{ play: { contentId: 'a', mediaType: 'movie' }, metric: 'vod_start_ms' }] }));
  assert.equal(await main(s.args('--report-only', 'rrm_cpu_pct_peak,rrm_fps_median'), s.env, s.deps), 0, s.lines.join('\n'));
  assert.deepEqual(Object.keys(s.seen.compareOpts?.reportOnly as object).sort(), ['rrm_cpu_pct_peak', 'rrm_fps_median', 'rrm_texture_bytes_peak', 'vod_start_ms']);
  const none = setup();
  assert.equal(await main(none.args(), none.env, none.deps), 0);
  assert.equal(none.seen.compareOpts?.reportOnly, undefined); // compareBuilds' own default
  for (const extra of [['--report-only', 'rrm_cpu_peak'], ['--report-only', ''], ['--report-only', 'rrm_fps_median,'], ['--report-only', 'bsprof_calls', '--profile-seconds', '0']]) {
    const bad = setup();
    assert.equal(await main(bad.args(...extra), bad.env, bad.deps), 2, extra.join(' '));
    assert.equal(bad.seen.runOpts, undefined, 'no Run for a bad option');
  }
  const prof = setup();
  assert.equal(await main(prof.args('--report-only', 'bsprof_calls'), prof.env, prof.deps), 0);
});

test('cli: --report-only can be repeated, and must leave something to gate', async () => {
  const s = setup();
  assert.equal(await main(s.args('--report-only', 'rrm_cpu_pct_peak', '--report-only', 'rrm_fps_median'), s.env, s.deps), 0);
  assert.deepEqual(Object.keys(s.seen.compareOpts?.reportOnly as object).sort(), ['rrm_cpu_pct_peak', 'rrm_fps_median', 'rrm_texture_bytes_peak']);
  const all = Object.values(RRM_PANEL_METRICS).flat().join(',');
  const none = setup();
  assert.equal(await main(none.args('--profile-seconds', '0', '--report-only', all), none.env, none.deps), 2);
  assert.equal(none.seen.runOpts, undefined);
  const profiled = setup();
  assert.equal(await main(profiled.args('--report-only', all), profiled.env, profiled.deps), 0); // the profiler metrics are left
});
