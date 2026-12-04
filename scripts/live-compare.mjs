// Live comparison on a Roku Cloud Emulator: STARTS ONE BILLED RCE RUN and always stops it.
// Compares the fixture channel with itself (aa) or with a copy whose per-key work is 100 times larger
// (ab), with compareBuilds and 3 repeats, then checks M1's Done when:
//   aa: the report passes, every metric is `same`, and every repeat has rrm_nodes_peak and
//       rrm_texture_bytes_peak above 0 (the scene was up in the window);
//   ab: bsprof_cpu_us comes out `worse`.
// Writes out/repeats.jsonl as it goes, then out/report.json and out/report.md, and adds the Markdown to
// the CI job summary.
//
//   RCE_TOKEN=... RCE_DEV_PASSWORD=... RCE_DEVICE=perf-poc-1 RCE_SNAPSHOT=perf-ready npm run live:compare -- aa
//
// Needs Resource Monitor at /opt/roku-resource-monitor on Linux (see live.yml). Optional: OUT (default out).
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { compareBuilds, reportMarkdown } from '../dist/index.js';
import { runOnRce } from './rce-run.mjs';

const mode = process.argv[2];
if (mode !== 'aa' && mode !== 'ab') throw new Error('Usage: live-compare.mjs aa|ab');
const out = process.env.OUT ?? 'out';
mkdirSync(out, { recursive: true });
// About 2 min per build and repeat, so 3 repeats of 2 builds need more than the smoke's 15 min.
const MAX_RUNTIME_S = 1500;
// Ends where it began, so it can loop for a whole Resource Monitor session.
const FLOW = { name: 'browse', steps: [{ press: 'Down', times: 6, gapMs: 1000 }, { press: 'Up', times: 6, gapMs: 1000 }] };

/** The fixture channel as a zip; `slow` makes each focus change do 100 times the work. */
function fixtureZip(slow) {
  const dir = mkdtempSync(path.join(tmpdir(), 'rpr-'));
  try {
    cpSync('test/fixtures/channel', dir, { recursive: true });
    if (slow) {
      const scene = path.join(dir, 'components', 'FixtureScene.xml');
      const xml = readFileSync(scene, 'utf8');
      if (!xml.includes('for i = 1 to 2000\n')) throw new Error('FixtureScene.xml changed: update the slow variant');
      writeFileSync(scene, xml.replace('for i = 1 to 2000\n', 'for i = 1 to 200000\n'));
    }
    execFileSync('zip', ['-qr', path.join(dir, 'channel.zip'), 'manifest', 'source', 'components'], { cwd: dir });
    return readFileSync(path.join(dir, 'channel.zip'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const base = fixtureZip(false);
const head = fixtureZip(mode === 'ab');
await runOnRce({ maxRuntimeS: MAX_RUNTIME_S }, async ({ instance, target, startedAtMs }) => {
  const { report, repeats } = await compareBuilds({
    device: instance,
    target,
    base,
    head,
    flow: FLOW,
    outDir: out,
    repeats: 3,
    // The flow takes about 12 s plus key latency; the capture also waits for the profiler to connect.
    profileSeconds: 40,
    rceStartedAtMs: startedAtMs,
    // Stop with what was measured, 2 min before the Run's cap.
    deadlineMs: startedAtMs + (MAX_RUNTIME_S - 120) * 1000,
    onRepeat: (r) => appendFileSync(path.join(out, 'repeats.jsonl'), `${JSON.stringify(r)}\n`),
    log: (event, data) => console.log(event, JSON.stringify(data)),
  });
  const md = reportMarkdown(report);
  writeFileSync(path.join(out, 'report.json'), JSON.stringify({ mode, report, repeats }, null, 2));
  writeFileSync(path.join(out, 'report.md'), md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## live compare: ${mode}\n\n${md}`);
  console.log(md);

  let ok;
  if (mode === 'aa') {
    const sceneUp = repeats.every((r) => r.metrics.rrm_nodes_peak > 0 && r.metrics.rrm_texture_bytes_peak > 0);
    const allSame = report.rows.every((r) => r.verdict === 'same');
    console.log('check', JSON.stringify({ ok: report.ok, allSame, sceneUp, rceMinutes: report.rceMinutes }));
    ok = report.ok && allSame && sceneUp;
  } else {
    const cpu = report.rows.find((r) => r.metric === 'bsprof_cpu_us');
    console.log('check', JSON.stringify({ bsprofCpu: cpu, rceMinutes: report.rceMinutes }));
    ok = cpu?.verdict === 'worse';
  }
  return ok;
});
