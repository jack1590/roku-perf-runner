import path from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { captureBsprof, captureResourceMonitor, RRM_PANELS, withBsprof, type RokuTarget } from 'roku-perf';
import { sceneRootCount } from './ecp.js';
import { RunnerError } from './errors.js';
import { runFlow, validateFlow, type Device, type Flow } from './flow.js';
import { bsprofMetrics, rrmMetrics, rrmPanelCounts, type Metrics, type SampleWindow } from './metrics.js';
import { buildReport, type Report } from './report.js';
import { readFileSync } from 'node:fs';

const APP_ID = /^[A-Za-z0-9_]{1,32}$/;
const BSPROF_METRICS = ['bsprof_cpu_us', 'bsprof_calls', 'bsprof_alloc_bytes', 'bsprof_alloc_count', 'bsprof_retained_bytes'];

/** A device that can also sideload, such as a roku-rce `RceInstance`. */
export type InstallDevice = Device & { install(zip: Buffer, fileName?: string): Promise<unknown> };

export interface CompareBuildsOptions {
  device: InstallDevice;
  /** Where roku-perf captures from: the same device, as a roku-perf target. */
  target: RokuTarget;
  /** Channel zips. Each is installed twice per repeat: with the profiler keys, and without any. */
  base: Buffer;
  head: Buffer;
  /** Runs once during each profile, and in a loop for each whole Resource Monitor session. Should end where it began. */
  flow: Flow;
  /** Capture files go here. */
  outDir: string;
  /** 1 to 10. Default 3. */
  repeats?: number;
  /** Default 5. */
  thresholdPct?: number;
  /** Default `dev`. */
  channelId?: string;
  /** Profile length; the flow must end before it. Default 20. */
  profileSeconds?: number;
  /** Resource Monitor length asked for; the file holds about 60 s whatever this is. Default 20. */
  rrmSeconds?: number;
  /** Longest wait for the scene after a launch. Default 90000. */
  sceneTimeoutMs?: number;
  /** When the Cloud Device Run started, to report the RCE minutes used. */
  rceStartedAtMs?: number;
  /** Progress lines, for a CI log. */
  log?: (event: string, data: Record<string, unknown>) => void;
  /** The clock for flow windows and RCE minutes; must match the clock of Resource Monitor timestamps (the host running it). */
  now?: () => number;
  /** Stand-ins for roku-perf's captures, for tests. */
  capture?: { bsprof?: typeof captureBsprof; rrm?: typeof captureResourceMonitor };
}

export interface RepeatRecord {
  build: 'base' | 'head';
  repeat: number;
  bsprofPath: string;
  rrmPath: string;
  rrmFlushed: boolean;
  window: SampleWindow;
  metrics: Metrics;
  panelCounts: Record<string, number>;
}

/** The two installs of one channel zip: `profile` with roku-perf's profiler keys, `plain` with every `bsprof_*` line removed. */
export function channelVariants(zip: Buffer): { profile: Buffer; plain: Buffer } {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(zip));
  } catch {
    throw new RunnerError('bad_input', 'the channel is not a zip');
  }
  if (!Object.hasOwn(files, 'manifest')) throw new RunnerError('bad_input', 'the channel zip has no manifest at its root');
  const manifest = strFromU8(files.manifest);
  const plain = manifest.split(/\r?\n/).filter((l) => !/^\s*bsprof_/.test(l)).join('\n');
  const rezip = (m: string) => Buffer.from(zipSync({ ...files, manifest: strToU8(m) }));
  return { profile: rezip(withBsprof(manifest)), plain: rezip(plain) };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const intIn = (n: unknown, lo: number, hi: number) => Number.isInteger(n) && (n as number) >= lo && (n as number) <= hi;

/**
 * Compares two channel builds on one device: per repeat (order ABBA), a profile of the flow on the
 * profiler install, then a Resource Monitor session on the plain install with the flow looping
 * throughout. Metrics come only from samples taken while the flow ran. Throws `flow_failed` or
 * `scene_timeout`; capture and device errors pass through.
 */
export async function compareBuilds(o: CompareBuildsOptions): Promise<{ report: Report; repeats: RepeatRecord[] }> {
  const repeats = o.repeats ?? 3;
  const channelId = o.channelId ?? 'dev';
  const profileSeconds = o.profileSeconds ?? 20;
  const rrmSeconds = o.rrmSeconds ?? 20;
  const sceneTimeoutMs = o.sceneTimeoutMs ?? 90_000;
  const thresholdPct = o.thresholdPct ?? 5;
  if (!intIn(repeats, 1, 10)) throw new RunnerError('bad_input', 'repeats must be a whole number 1..10');
  if (!APP_ID.test(channelId)) throw new RunnerError('bad_input', 'channelId must be an app id such as dev');
  if (!intIn(profileSeconds, 1, 600) || !intIn(rrmSeconds, 1, 600)) throw new RunnerError('bad_input', 'profileSeconds and rrmSeconds must be whole seconds 1..600');
  if (!intIn(sceneTimeoutMs, 1, 600_000)) throw new RunnerError('bad_input', 'sceneTimeoutMs must be 1..600000');
  if (!(Number.isFinite(thresholdPct) && thresholdPct >= 0)) throw new RunnerError('bad_input', 'thresholdPct must be a finite number >= 0');
  const flow = validateFlow(o.flow);
  const variants = { base: channelVariants(o.base), head: channelVariants(o.head) };
  const now = o.now ?? Date.now;
  const log = o.log ?? (() => {});
  const bsprof = o.capture?.bsprof ?? captureBsprof;
  const rrm = o.capture?.rrm ?? captureResourceMonitor;
  const launch: Flow = { name: 'launch', steps: [{ launch: channelId }, { until: { activeApp: channelId }, timeoutMs: 30_000 }] };

  const run = async (f: Flow) => {
    const r = await runFlow(o.device, f);
    if (!r.ok) throw new RunnerError('flow_failed', `flow ${f.name} failed: ${r.steps.find((s) => s.error)?.error ?? 'unknown'}`);
  };
  const waitForScene = async () => {
    const started = Date.now();
    for (;;) {
      const roots = sceneRootCount(await o.device.ecp('query/sgnodes/roots').catch(() => ''));
      if (roots !== undefined && roots > 0) return;
      if (Date.now() - started > sceneTimeoutMs) throw new RunnerError('scene_timeout', `no scene after ${sceneTimeoutMs} ms`);
      await sleep(250);
    }
  };
  // The profiler stream answers 503 for a moment after the channel starts: retry for up to 10 s.
  const profile = async (out: string) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await bsprof({ target: o.target, out, seconds: profileSeconds });
      } catch (e) {
        if (attempt >= 10 || !/HTTP 503/.test((e as Error).message)) throw e;
        await sleep(1000);
      }
    }
  };

  const records: RepeatRecord[] = [];
  for (let i = 0; i < repeats; i++) {
    const order: ('base' | 'head')[] = i % 2 === 0 ? ['base', 'head'] : ['head', 'base'];
    for (const build of order) {
      const name = `${build}-${i + 1}`;
      // Profile: the capture connects at once (a profiler build waits for it), then the flow runs once.
      await o.device.install(variants[build].profile, `${name}-profile.zip`);
      await run(launch);
      const bsprofPath = path.join(o.outDir, `${name}.bsprof`);
      const profStarted = now();
      const capture = profile(bsprofPath);
      capture.catch(() => {});
      await waitForScene();
      await run(flow);
      if (now() - profStarted > profileSeconds * 1000) throw new RunnerError('bad_input', `the flow outlasted the ${profileSeconds} s profile: raise profileSeconds`);
      await capture;

      // Resource Monitor: the plain install, with the flow looping until the session is saved.
      await o.device.install(variants[build].plain, `${name}-plain.zip`);
      await run(launch);
      await waitForScene();
      const rrmPath = path.join(o.outDir, `${name}.rrm.json`);
      let endedAt: number | undefined;
      const session = rrm({ target: o.target, outFile: rrmPath, seconds: rrmSeconds, panels: [...RRM_PANELS], channelId }).finally(() => {
        endedAt = now();
      });
      session.catch(() => {});
      const fromMs = now();
      try {
        // The pause lets timers run between loops, so a flow that never waits can't starve the capture.
        do {
          await run(flow);
          await sleep(100);
        } while (endedAt === undefined);
      } finally {
        await session.catch(() => {}); // never leave a capture running behind a failed flow
      }
      const s = await session;
      const window = { fromMs, toMs: endedAt ?? now() };
      const file = readFileSync(s.path);
      const metrics = { ...bsprofMetrics(readFileSync(bsprofPath)), ...rrmMetrics(file, window) };
      const panelCounts = rrmPanelCounts(file, window);
      records.push({ build, repeat: i + 1, bsprofPath, rrmPath: s.path, rrmFlushed: s.flushed, window, metrics, panelCounts });
      log('repeat', { build, repeat: i + 1, flushed: s.flushed, panelCounts });
    }
  }

  const side = (b: 'base' | 'head') => records.filter((r) => r.build === b).map((r) => ({ metrics: r.metrics, panelCounts: r.panelCounts }));
  const report = buildReport({
    base: side('base'),
    head: side('head'),
    thresholdPct,
    expected: BSPROF_METRICS,
    ...(o.rceStartedAtMs === undefined ? {} : { rceMinutes: Math.round((now() - o.rceStartedAtMs) / 600) / 100 }),
  });
  return { report, repeats: records };
}
