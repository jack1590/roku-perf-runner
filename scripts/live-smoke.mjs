// Live smoke on a Roku Cloud Emulator: STARTS ONE BILLED RCE RUN and always stops it.
// Starts the Cloud Device from its Snapshot, sideloads test/fixtures/channel with the profiler on,
// runs a short flow while capturing a 15 s profile, then a Resource Monitor session (Linux: Resource
// Monitor installed at /opt/roku-resource-monitor, see live.yml), then stops the device. The session
// asks for 20 s, but headless Resource Monitor saves on a 60 s timer, so the file holds about 60 s.
//
//   RCE_TOKEN=... RCE_DEV_PASSWORD=... RCE_DEVICE=perf-poc-1 RCE_SNAPSHOT=perf-ready npm run live
//
// The Snapshot needs Network access = Permissive (ECP answers 403 in Limited mode) and dev mode on.
// Optional: OUT (default out).
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { captureBsprof, captureResourceMonitor, RRM_PANELS, withBsprof } from 'roku-perf';
import { bsprofMetrics, rrmMetrics, runFlow } from '../dist/index.js';
import { runOnRce } from './rce-run.mjs';

// Session JSON key for each Resource Monitor panel (session.live), from Resource Monitor 5.1.0 output.
const PANEL_KEYS = {
  memory: 'channel_system_memory_usage',
  graphics_memory: 'channel_graphics_memory_usage',
  cpu: 'channel_cpu_usage',
  scenegraph_nodes: 'channel_graph_metrics',
  frame_rate: 'graphics_rendering_frame_rate',
  registry_usage: 'registry_usage',
  sgrendezvous: 'sgrendezvous',
  object_byte_count: 'bs_objects',
};
// Metrics the fixture channel must give. Frame rate is left out: a still screen may render no frames.
const EXPECTED_BSPROF = ['bsprof_cpu_us', 'bsprof_calls', 'bsprof_alloc_bytes', 'bsprof_alloc_count', 'bsprof_retained_bytes'];
const EXPECTED_RRM = ['rrm_memory_used_bytes_peak', 'rrm_cpu_pct_peak', 'rrm_texture_bytes_peak', 'rrm_nodes_peak', 'rrm_registry_bytes_peak', 'rrm_bs_objects_peak'];
const out = process.env.OUT ?? 'out';

/** The fixture channel as a zip, with the profiler streaming to the network. */
function fixtureZip() {
  const dir = mkdtempSync(path.join(tmpdir(), 'rpr-'));
  try {
    cpSync('test/fixtures/channel', dir, { recursive: true });
    const manifest = path.join(dir, 'manifest');
    writeFileSync(manifest, withBsprof(readFileSync(manifest, 'utf8')));
    execFileSync('zip', ['-qr', path.join(dir, 'channel.zip'), 'manifest', 'source', 'components'], { cwd: dir });
    return readFileSync(path.join(dir, 'channel.zip'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The profiler stream answers 503 for a moment after the channel starts: retry for up to 10 s.
// ponytail: a fixed retry here; move it into roku-perf's captureBsprof if other callers hit it.
async function captureProfile(options) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await captureBsprof(options);
    } catch (e) {
      if (attempt >= 10 || !/HTTP 503/.test(e.message)) throw e;
      console.log(`profiler not ready (503), retry ${attempt}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

const zip = fixtureZip();
await runOnRce({ maxRuntimeS: 900 }, async ({ instance, target }) => {
  let failed = false;
  console.log('install', (await instance.install(zip, 'fixture.zip')).outcome);

  // Start the channel first: the profiler stream exists only while it runs.
  const start = await runFlow(instance, { name: 'start', steps: [{ launch: 'dev' }, { until: { activeApp: 'dev' }, timeoutMs: 30_000 }] });
  console.log('flow', JSON.stringify(start));
  if (!start.ok) throw new Error('the fixture channel did not start');

  // Profile the key presses: the capture runs while the flow does, then presses Home to end it.
  const capture = captureProfile({ target, out: path.join(out, 'smoke.bsprof'), seconds: 15 });
  capture.catch(() => {}); // an early failure must not crash the script before `finally` stops the Run
  const browse = await runFlow(instance, { name: 'browse', steps: [{ wait: 5000 }, { press: 'Down', times: 3, gapMs: 500 }] });
  console.log('flow', JSON.stringify(browse));
  if (!browse.ok) failed = true;
  const b = await capture;
  const bm = b.bytes > 0 ? bsprofMetrics(readFileSync(b.path)) : {};
  const bsprofMissing = EXPECTED_BSPROF.filter((k) => !Object.hasOwn(bm, k));
  console.log('bsprof', JSON.stringify({ path: b.path, bytes: b.bytes, endedBy: b.endedBy, homeStatus: b.homeStatus, metrics: bm, metricsMissing: bsprofMissing }));
  if (b.endedBy !== 'device' || b.bytes === 0 || bsprofMissing.length) failed = true;

  // The profile ended with Home: start the channel again for the Resource Monitor session.
  const again = await runFlow(instance, { name: 'start', steps: [{ launch: 'dev' }, { until: { activeApp: 'dev' }, timeoutMs: 30_000 }] });
  console.log('flow', JSON.stringify(again));
  if (!again.ok) throw new Error('the fixture channel did not start again');
  const rrm = captureResourceMonitor({ target, outFile: path.join(out, 'smoke-rrm.json'), seconds: 20, panels: [...RRM_PANELS] });
  rrm.catch(() => {});
  const browse2 = await runFlow(instance, { name: 'browse', steps: [{ wait: 2000 }, { press: 'Down', times: 6, gapMs: 1000 }, { press: 'Up', times: 6, gapMs: 1000 }] });
  console.log('flow', JSON.stringify(browse2));
  if (!browse2.ok) failed = true;
  const s = await rrm;
  const file = readFileSync(s.path);
  const live = JSON.parse(file.toString('utf8')).session?.live ?? {};
  const missing = RRM_PANELS.filter((p) => !(live[PANEL_KEYS[p]]?.length > 0));
  const rm = rrmMetrics(file);
  const rrmMissing = EXPECTED_RRM.filter((k) => !Object.hasOwn(rm, k));
  console.log('rrm', JSON.stringify({ path: s.path, bytes: s.bytes, flushed: s.flushed, panelsMissing: missing, metrics: rm, metricsMissing: rrmMissing }));
  if (!s.flushed || missing.length || rrmMissing.length) failed = true;
  return !failed;
});
