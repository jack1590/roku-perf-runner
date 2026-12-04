// Live comparison on a Roku Cloud Emulator through the CLI: STARTS ONE BILLED RCE RUN and always stops it.
// Compares the fixture channel with itself (aa) or with a copy whose per-key work is 100 times larger
// (ab), with 3 repeats, then checks M1's Done when:
//   aa: the report passes, every gated metric is `same`, and every repeat has rrm_nodes_peak and
//       rrm_texture_bytes_peak above 0 (the scene was up in the window);
//   ab: bsprof_cpu_us comes out `worse`.
// The CLI writes out/repeats.jsonl, out/report.json and out/report.md, and the CI job summary.
//
//   RCE_TOKEN=... RCE_DEV_PASSWORD=... RCE_DEVICE=perf-poc-1 RCE_SNAPSHOT=perf-ready npm run live:compare -- aa
//
// Needs Resource Monitor at /opt/roku-resource-monitor on Linux (see live.yml). Optional: OUT (default out).
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cliMain } from '../dist/index.js';
import { fixtureZip } from './fixture-zip.mjs';

const mode = process.argv[2];
if (mode !== 'aa' && mode !== 'ab') throw new Error('Usage: live-compare.mjs aa|ab');
// The CLI gets the secrets in its own copy; they leave this process's environment before zip runs.
const env = { ...process.env };
delete process.env.RCE_TOKEN;
delete process.env.RCE_DEV_PASSWORD;
const out = process.env.OUT ?? 'out';
mkdirSync(out, { recursive: true });
// Ends where it began, so it can loop for a whole Resource Monitor session.
const FLOW = { name: 'browse', steps: [{ press: 'Down', times: 6, gapMs: 1000 }, { press: 'Up', times: 6, gapMs: 1000 }] };

const dir = mkdtempSync(path.join(tmpdir(), 'rpr-live-'));
writeFileSync(path.join(dir, 'base.zip'), fixtureZip());
writeFileSync(path.join(dir, 'head.zip'), fixtureZip({ slow: mode === 'ab' }));
writeFileSync(path.join(dir, 'flow.json'), JSON.stringify(FLOW));

const code = await cliMain(
  // The flow takes about 12 s plus key latency; the capture also waits for the profiler to connect.
  ['compare', '--base', path.join(dir, 'base.zip'), '--head', path.join(dir, 'head.zip'), '--flow', path.join(dir, 'flow.json'), '--out', out, '--repeats', '3', '--profile-seconds', '40', '--max-minutes', '25'],
  env,
);
console.log('cli exit', code);
if (code === 2) {
  process.exitCode = 1;
} else {
  const report = JSON.parse(readFileSync(path.join(out, 'report.json'), 'utf8'));
  let ok;
  if (mode === 'aa') {
    const repeats = readFileSync(path.join(out, 'repeats.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const sceneUp = repeats.every((r) => r.metrics.rrm_nodes_peak > 0 && r.metrics.rrm_texture_bytes_peak > 0);
    const allSame = report.rows.every((r) => r.verdict === 'same');
    console.log('check', JSON.stringify({ ok: report.ok, allSame, sceneUp, rceMinutes: report.rceMinutes }));
    ok = code === 0 && allSame && sceneUp;
  } else {
    const cpu = report.rows.find((r) => r.metric === 'bsprof_cpu_us');
    console.log('check', JSON.stringify({ bsprofCpu: cpu, rceMinutes: report.rceMinutes }));
    ok = code === 1 && cpu?.verdict === 'worse';
  }
  if (!ok) process.exitCode = 1;
}
