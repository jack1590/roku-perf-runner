import path from 'node:path';
import zlib from 'node:zlib';
import { unzipSync, zipSync } from 'fflate';
import { captureBsprof, captureResourceMonitor, RRM_PANELS, withBsprof, type RokuTarget } from 'roku-perf';
import { activeAppId, sceneRootCount } from './ecp.js';
import { errorText, escapeText, RunnerError } from './errors.js';
import { runFlow, startMetrics, validateFlow, type Device, type Flow } from './flow.js';
import { bsprofMetrics, RCE_REPORT_ONLY, rrmMetrics, rrmPanelCounts, type Metrics, type SampleWindow } from './metrics.js';
import { buildReport, checkReportOnly, type Report } from './report.js';
import { median } from './stats.js';
import { mkdirSync, readFileSync, statSync } from 'node:fs';

const APP_ID = /^[A-Za-z0-9_]{1,32}$/;
// Roku caps a sideloaded channel far below these; anything bigger is not a channel.
const MAX_ZIP_BYTES = 64 * 1024 * 1024;
const MAX_UNZIPPED_BYTES = 256 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
// Strict, and a leading BOM is part of the name.
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
// What fflate uses for names flagged UTF-8.
const FFLATE_UTF8 = new TextDecoder();
const SCENE_POLL_MS = 5_000;
const INSTALL_TRIES = 4;
/** The device or its gateway could not be reached: the same request may work in a moment. */
const unreachable = (e: unknown) => {
  const { status, code } = (e ?? {}) as { status?: unknown; code?: unknown };
  return status === 502 || status === 503 || status === 504 || code === 'network';
};
// A one-hour Resource Monitor session is about 3 MB; a profile of a busy minute, a few MB.
const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;
/** What `compareBuilds` reports without a verdict unless told otherwise: texture on RCE, and the flow's start times. */
export const defaultReportOnly = (flow: Flow): Record<string, string> => ({
  ...RCE_REPORT_ONLY,
  ...Object.fromEntries(startMetrics(flow).map((m) => [m, 'no noise band yet: polling, ads and the network move it'])),
});
export const BSPROF_METRICS: readonly string[] = ['bsprof_cpu_us', 'bsprof_calls', 'bsprof_alloc_bytes', 'bsprof_alloc_count', 'bsprof_retained_bytes'];

/**
 * A device that can also sideload, such as a roku-rce `RceInstance`. With `deleteDevChannel`, the
 * old channel is deleted before each install, so what it left on the device is freed first.
 */
export type InstallDevice = Device & { install(zip: Buffer, fileName?: string): Promise<unknown>; deleteDevChannel?(): Promise<unknown> };

export interface CompareBuildsOptions {
  device: InstallDevice;
  /** Where roku-perf captures from: the same device, as a roku-perf target. */
  target: RokuTarget;
  /** Channel zips. Each is installed twice per repeat: with the profiler keys (unless `profileSeconds` is 0), and without any. */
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
  /**
   * Metrics shown without a verdict, with the reason. Default `RCE_REPORT_ONLY` and the flow's start
   * times; `{}` gates every metric.
   */
  reportOnly?: Readonly<Record<string, string>>;
  /** Default `dev`. */
  channelId?: string;
  /**
   * Profile length. Default 30. 0 skips the profiler: no profiler metrics, and only the plain install.
   * Use it for a flow the profiler slows too much, such as starting playback on a big channel. A flow that alone takes longer throws `bad_input`; a scene too late for
   * the flow to end inside the profile throws `profile_too_short` (after one more try).
   */
  profileSeconds?: number;
  /** Resource Monitor length asked for; the file holds about 60 s whatever this is. Default 20. */
  rrmSeconds?: number;
  /** Longest wait for the scene after a launch. Default 90000. */
  sceneTimeoutMs?: number;
  /**
   * Before the first measurement, launch the base build without the profiler and wait for its scene
   * (up to this many ms), so the first measured launch doesn't pay for a device just booted. 0 skips
   * it. Default 240000.
   */
  warmUpMs?: number;
  /**
   * Epoch ms to finish by, such as the Run's cap less a margin. `compareBuilds` throws `out_of_time`
   * when the warm-up would leave less than one repeat of both builds (2 × `typicalTryMs()`), and before each build and repeat that the
   * longest one so far (or, before a retry, a whole one with stalls) says would overrun it.
   */
  deadlineMs?: number;
  /** Called with each build and repeat as it completes, so a later failure keeps what was measured. */
  onRepeat?: (record: RepeatRecord) => void;
  /** When the Cloud Device Run started, to report the RCE minutes used. */
  rceStartedAtMs?: number;
  /** Progress lines, for a CI log. */
  log?: (event: string, data: Record<string, unknown>) => void;
  /** The clock for flow windows and RCE minutes; must match the clock of Resource Monitor timestamps (the host running it). */
  now?: () => number;
  /** Pause before an install is tried again. Default 5000. */
  installRetryMs?: number;
  /** Stand-ins for roku-perf's captures, for tests. */
  capture?: { bsprof?: typeof captureBsprof; rrm?: typeof captureResourceMonitor };
}

export interface RepeatRecord {
  build: 'base' | 'head';
  repeat: number;
  /** Undefined when `profileSeconds` is 0. */
  bsprofPath?: string;
  rrmPath: string;
  rrmFlushed: boolean;
  window: SampleWindow;
  metrics: Metrics;
  panelCounts: Record<string, number>;
}

export interface ZipLimits {
  /** Default 64 MiB. */
  zipBytes?: number;
  /** All entries, unzipped. Default 256 MiB. */
  unzippedBytes?: number;
  /** Default 10000. */
  entries?: number;
}

type CentralEntry = { crc: number; name: string };

/** A file name for an error message: quoted, cut to 64 characters, control characters escaped. */
const showName = (n: string) => `"${escapeText(n.slice(0, 64))}"`;

/**
 * From the zip's central directory: each entry's CRC-32 and its real name (its own bytes as UTF-8),
 * keyed by the name fflate gives it. `undefined` if the directory can't be read. Throws `bad_input`
 * for a name that isn't UTF-8, or for two entries fflate would read as one.
 */
function centralEntries(zip: Buffer): Map<string, CentralEntry> | undefined {
  const min = Math.max(0, zip.length - 65_557);
  let end = -1;
  for (let i = zip.length - 22; i >= min; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) return undefined;
  let count = zip.readUInt16LE(end + 8);
  let at = zip.readUInt32LE(end + 16);
  // zip64 (`zip -fz`): the real count and offset are in the zip64 end record its locator points at.
  if ((count === 0xffff || at === 0xffffffff) && end >= 20 && zip.readUInt32LE(end - 20) === 0x07064b50) {
    const z64 = Number(zip.readBigUInt64LE(end - 12));
    if (z64 + 56 > zip.length || zip.readUInt32LE(z64) !== 0x06064b50) return undefined;
    count = Number(zip.readBigUInt64LE(z64 + 24));
    at = Number(zip.readBigUInt64LE(z64 + 48));
  }
  const byKey = new Map<string, CentralEntry>();
  for (let n = 0; n < count; n++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== 0x02014b50) return undefined;
    const nameLen = zip.readUInt16LE(at + 28);
    const raw = zip.subarray(at + 46, at + 46 + nameLen);
    // fflate decodes a name flagged UTF-8 (bit 11) with a default TextDecoder, and any other as
    // latin1 (Info-ZIP on Unix leaves the flag off). zipSync writes names back as UTF-8, so the real
    // name is the raw bytes as strict UTF-8; bytes that aren't UTF-8 have no name we can trust.
    const key = zip.readUInt16LE(at + 8) & 0x800 ? FFLATE_UTF8.decode(raw) : raw.toString('latin1');
    let name: string;
    try {
      name = UTF8.decode(raw);
    } catch {
      throw new RunnerError('bad_input', `the channel entry name ${showName(key)} is not UTF-8`);
    }
    if (byKey.has(key)) throw new RunnerError('bad_input', `the channel has two entries named ${showName(name)}`);
    byKey.set(key, { crc: zip.readUInt32LE(at + 16), name });
    at += 46 + nameLen + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return byKey;
}

/** Most a Resource Monitor session waits for its file after `rrmSeconds` (roku-perf's flush timeout). */
const FLUSH_WAIT_S = 75;

/** `compareBuilds`' defaults for `profileSeconds` and `rrmSeconds`, shared with `typicalTryMs`. */
const DEFAULT_PROFILE_S = 30;
const DEFAULT_RRM_S = 20;
const DEFAULT_SCENE_MS = 90_000;

/** Time to allow for the warm-up when sizing a Run: one stalled launch (`sceneTimeoutMs`) and a relaunch. */
export function warmUpAllowanceMs(sceneTimeoutMs = DEFAULT_SCENE_MS): number {
  return sceneTimeoutMs + 60_000;
}

/**
 * About how long one build and repeat takes when nothing stalls: the profile, the Resource Monitor
 * session with a typical wait for its flush (60 s; at most `FLUSH_WAIT_S`), and 60 s for two installs
 * and two launches. The CLI sizes its minimum Run with it, and `compareBuilds` keeps twice that (one
 * repeat of both builds) when it warms up.
 */
export function typicalTryMs(profileSeconds = DEFAULT_PROFILE_S, rrmSeconds = DEFAULT_RRM_S): number {
  // Without a profile there is one install and launch less.
  return (profileSeconds + rrmSeconds + 60 + (profileSeconds > 0 ? 60 : 25)) * 1000;
}

/**
 * The two installs of one channel zip: `profile` with roku-perf's profiler keys, `plain` with every
 * `bsprof_*` line removed. `warmUp` is `plain` without Instant Resume, so Home closes it. `limits` caps the zip, its unzipped size and its entry count; a field left
 * out keeps its default. An entry whose content does not match its header's CRC-32 is refused.
 */
export function channelVariants(zip: Buffer, limits: ZipLimits = {}): { profile: Buffer; plain: Buffer; warmUp: Buffer } {
  const { zipBytes = MAX_ZIP_BYTES, unzippedBytes = MAX_UNZIPPED_BYTES, entries = MAX_ENTRIES } = limits;
  if (!Buffer.isBuffer(zip) || zip.length > zipBytes) throw new RunnerError('bad_input', `the channel must be a zip of at most ${zipBytes} bytes`);
  let files: Record<string, Uint8Array>;
  let total = 0;
  let count = 0;
  try {
    // Checked before anything is inflated. A stored entry is copied by its compressed size, so each
    // entry counts the larger of its two sizes.
    files = unzipSync(new Uint8Array(zip), {
      filter: (f) => {
        if (++count > entries) throw new RunnerError('bad_input', `the channel has more than ${entries} entries`);
        total += Math.max(f.size, f.originalSize);
        if (total > unzippedBytes) throw new RunnerError('bad_input', `the channel unzips to more than ${unzippedBytes} bytes`);
        return true;
      },
    });
  } catch (e) {
    if (e instanceof RunnerError) throw e;
    throw new RunnerError('bad_input', 'the channel is not a zip');
  }
  // fflate trusts the sizes in the headers and cuts an entry to them: a CRC that doesn't match catches it.
  const central = centralEntries(zip);
  if (!central) throw new RunnerError('bad_input', 'the channel is not a zip');
  for (const [name, data] of Object.entries(files)) {
    if (central.get(name)?.crc !== zlib.crc32(data)) throw new RunnerError('bad_input', `the channel entry ${showName(name)} does not match its header`);
  }
  // Every entry must come out of fflate under its own key (it merges equal keys and drops `__proto__`).
  if (Object.keys(files).length !== central.size) throw new RunnerError('bad_input', 'the channel has entries with clashing names');
  // Put each entry under its real name, so the installed channel has the caller's file names.
  const named: Record<string, Uint8Array> = {};
  for (const [key, data] of Object.entries(files)) {
    const real = (central.get(key) as CentralEntry).name; // every key was checked just above
    if (Object.hasOwn(named, real)) throw new RunnerError('bad_input', `the channel has two entries named ${showName(real)}`);
    named[real] = data;
  }
  files = named;
  if (!Object.hasOwn(files, 'manifest')) throw new RunnerError('bad_input', 'the channel zip has no manifest at its root');
  // latin1 maps each byte to one character and back, so bytes that are not UTF-8 survive the edit.
  // A UTF-8 BOM reads as three latin1 characters, not whitespace: set it aside so the first line matches.
  const text = Buffer.from(files.manifest).toString('latin1');
  const bom = text.startsWith('\xef\xbb\xbf') ? '\xef\xbb\xbf' : '';
  const manifest = text.slice(bom.length);
  const without = (m: string, line: RegExp) => m.split(/\r?\n/).filter((l) => !line.test(l)).join('\n');
  const plain = without(manifest, /^\s*bsprof_/);
  const rezip = (m: string) => Buffer.from(zipSync({ ...files, manifest: new Uint8Array(Buffer.from(bom + m, 'latin1')) }));
  // A profile is complete only once the channel exits, and Home ends it: with Instant Resume, Home only
  // suspends the channel. Line data is not in the totals, and collecting it slows a big channel down.
  const RESUME = /^\s*sdk_instant_resume\s*=/;
  return { profile: rezip(withBsprof(without(manifest, RESUME), { lines: false })), plain: rezip(plain), warmUp: rezip(without(plain, RESUME)) };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// A capture that wrote no file, or one too big to be ours, reads as empty, which the readers turn
// into no metrics: the report fails closed.
const readOrEmpty = (p: string) => {
  try {
    if (statSync(p).size > MAX_CAPTURE_BYTES) return Buffer.alloc(0);
    return readFileSync(p);
  } catch {
    return Buffer.alloc(0);
  }
};
const intIn = (n: unknown, lo: number, hi: number) => Number.isInteger(n) && (n as number) >= lo && (n as number) <= hi;

/**
 * Compares two channel builds on one device: per repeat (order ABBA), a profile of the flow on the
 * profiler install, then a Resource Monitor session on the plain install with the flow looping
 * throughout. Resource Monitor metrics come only from samples taken while the flow looped; profiler
 * totals cover the whole capture (channel start, the flow, the idle tail and the Home that ends it).
 * Throws `bad_input`, `flow_failed`, `scene_timeout`, `profile_too_short`, `out_of_time`,
 * `channel_exited` or `ecp_forbidden`; capture and device errors pass through.
 */
export async function compareBuilds(o: CompareBuildsOptions): Promise<{ report: Report; repeats: RepeatRecord[] }> {
  const repeats = o.repeats ?? 3;
  const channelId = o.channelId ?? 'dev';
  const profileSeconds = o.profileSeconds ?? DEFAULT_PROFILE_S;
  const rrmSeconds = o.rrmSeconds ?? DEFAULT_RRM_S;
  const sceneTimeoutMs = o.sceneTimeoutMs ?? DEFAULT_SCENE_MS;
  const warmUpMs = o.warmUpMs ?? 240_000;
  const thresholdPct = o.thresholdPct ?? 5;
  const installRetryMs = o.installRetryMs ?? 5_000;
  if (!intIn(repeats, 1, 10)) throw new RunnerError('bad_input', 'repeats must be a whole number 1..10');
  if (!APP_ID.test(channelId)) throw new RunnerError('bad_input', 'channelId must be an app id such as dev');
  if (!intIn(profileSeconds, 0, 600) || !intIn(rrmSeconds, 1, 600)) throw new RunnerError('bad_input', 'profileSeconds must be whole seconds 0..600, and rrmSeconds 1..600');
  if (!intIn(sceneTimeoutMs, 1, 600_000)) throw new RunnerError('bad_input', 'sceneTimeoutMs must be 1..600000');
  if (!intIn(warmUpMs, 0, 600_000)) throw new RunnerError('bad_input', 'warmUpMs must be 0..600000');
  if (!intIn(installRetryMs, 0, 60_000)) throw new RunnerError('bad_input', 'installRetryMs must be 0..60000');
  if (o.deadlineMs !== undefined && !Number.isFinite(o.deadlineMs)) throw new RunnerError('bad_input', 'deadlineMs must be a finite epoch time');
  if (!(Number.isFinite(thresholdPct) && thresholdPct >= 0)) throw new RunnerError('bad_input', 'thresholdPct must be a finite number >= 0');
  const flow = validateFlow(o.flow);
  // Checked before anything is installed: a bad map would otherwise fail only after the billed Run.
  const starts = startMetrics(flow);
  const reportOnly = o.reportOnly === undefined ? defaultReportOnly(flow) : o.reportOnly;
  checkReportOnly(reportOnly);
  mkdirSync(o.outDir, { recursive: true });
  const variants = { base: channelVariants(o.base), head: channelVariants(o.head) };
  const now = o.now ?? Date.now;
  const log = o.log ?? (() => {});
  const bsprof = o.capture?.bsprof ?? captureBsprof;
  const rrm = o.capture?.rrm ?? captureResourceMonitor;
  const launch: Flow = { name: 'launch', steps: [{ launch: channelId }, { until: { activeApp: channelId }, timeoutMs: 30_000 }] };

  // Time spent on installs that failed: it says nothing about how long a try takes.
  let lostMs = 0;
  /** Installs a build. `roomMs` is what must still fit before the deadline after a retry. */
  const install = async (zip: Buffer, fileName: string, roomMs: number) => {
    // Deleting and installing can both be repeated, so a retry starts over.
    for (let attempt = 1; ; attempt++) {
      const began = now();
      try {
        if (o.device.deleteDevChannel) await o.device.deleteDevChannel();
        await o.device.install(zip, fileName);
        return;
      } catch (e) {
        const tooLate = o.deadlineMs !== undefined && now() + installRetryMs + roomMs > o.deadlineMs;
        if (attempt >= INSTALL_TRIES || tooLate || !unreachable(e)) throw e;
        log('install retry', { file: fileName, attempt, reason: errorText(e) });
        await sleep(installRetryMs);
        lostMs += now() - began;
      }
    }
  };
  const run = async (f: Flow, signal?: AbortSignal) => {
    const r = await runFlow(o.device, f, { signal });
    if (!r.ok) throw new RunnerError('flow_failed', `flow ${f.name} failed: ${r.steps.find((s) => s.error)?.error ?? 'unknown'}`);
    return r;
  };
  // One ECP query that answers '' after SCENE_POLL_MS: a hung call must not stall anything. It gives
  // back its own error, if it had one, so a timeout can say why and a refusal can stop at once.
  const probe = async (ecpPath: string): Promise<{ answer: string; error?: unknown }> => {
    let timer: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      o.device.ecp(ecpPath).then(
        (answer) => ({ answer }),
        (error: unknown) => ({ answer: '', error }),
      ),
      new Promise<{ answer: string }>((r) => (timer = setTimeout(() => r({ answer: '' }), SCENE_POLL_MS))),
    ]);
    clearTimeout(timer);
    return result;
  };
  /** What is in front instead of the channel; undefined while the channel is. An unreadable answer is asked again. */
  const otherAppInFront = async (): Promise<string | undefined> => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (attempt > 1) await sleep(500);
      const { answer } = await probe('query/active-app');
      const id = activeAppId(answer);
      if (id === channelId) return undefined;
      // A whole answer with no app id is the Home screen of some devices.
      if (id !== undefined || (typeof answer === 'string' && answer.includes('</active-app>'))) return id ?? 'Home';
    }
    throw new RunnerError('flow_failed', 'could not confirm that the channel still runs: ECP gave no readable active app');
  };
  const exitedInLoop = (front: string, cause?: Error) =>
    new RunnerError('channel_exited', `the channel exited during the flow, in the Resource Monitor session (in front: ${front})${cause ? ` (${cause.message})` : ''}`);
  const waitForScene = async (timeoutMs = sceneTimeoutMs) => {
    const started = Date.now();
    let last = 'no answer';
    // The error of the latest roots query only: an answer after an error clears it.
    let lastError: unknown;
    for (;;) {
      const p = await probe('query/sgnodes/roots');
      lastError = p.error;
      const roots = sceneRootCount(p.answer);
      if (roots !== undefined && roots > 0) return;
      // ECP refusing the query won't change by waiting (Limited network access, wrong device). roku-rce's
      // `ecp()` throws `code: 'ecp_forbidden'` on a 403 (since 1.0.0).
      if ((lastError as { code?: unknown } | undefined)?.code === 'ecp_forbidden') {
        throw new RunnerError('ecp_forbidden', `ECP refused the scene query (${errorText(lastError)}): the Snapshot needs Network access Permissive`);
      }
      last = roots === undefined ? 'no answer' : `${roots} root nodes`;
      if (Date.now() - started > timeoutMs) {
        const app = activeAppId((await probe('query/active-app')).answer) ?? 'none';
        const why = lastError === undefined ? '' : `, last error: ${errorText(lastError)}`;
        throw new RunnerError('scene_timeout', `no scene after ${timeoutMs} ms (last: ${last}, active app: ${app}${why})`);
      }
      await sleep(250);
    }
  };
  // The profiler stream answers 503 for a moment after the channel starts: retry for up to 10 s.
  // ponytail: a fixed retry, also in scripts/live-smoke.mjs; move it into roku-perf's captureBsprof.
  const profile = async (out: string, signal: AbortSignal) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await bsprof({ target: o.target, out, seconds: profileSeconds, signal });
      } catch (e) {
        if (attempt >= 10 || !/HTTP 503/.test((e as Error).message)) throw e;
        await sleep(1000);
      }
    }
  };

  /** Profiles one run of the flow on the profiler install and gives the file's path. */
  const profileFlow = async (build: 'base' | 'head', name: string): Promise<string> => {
    // Profile: the capture connects at once (a profiler build waits for it), then the flow runs once.
    await install(variants[build].profile, `${name}-profile.zip`, typicalTryMs(profileSeconds, rrmSeconds));
    await run(launch);
    const bsprofPath = path.join(o.outDir, `${name}.bsprof`);
    // The profile phase is timed on the real clock: it compares lengths, not windows.
    const profAbort = new AbortController();
    const capStart = Date.now();
    let profEnded: number | undefined;
    // The capture ends by closing the channel: a step that still polls would wait for nothing.
    const flowStop = new AbortController();
    const capture = profile(bsprofPath, profAbort.signal).finally(() => {
      profEnded = Date.now();
      flowStop.abort();
    });
    capture.catch(() => {});
    const exitedEarly = (endedAt: number) => endedAt - capStart < profileSeconds * 900;
    const exited = (endedAt: number) => new RunnerError('channel_exited', `the channel exited ${Math.round((endedAt - capStart) / 1000)} s into the ${profileSeconds} s profile, during the flow`);
    let flowEnded: number;
    let sceneAt: number | undefined;
    try {
      await waitForScene();
      sceneAt = Date.now();
      await run(flow, flowStop.signal);
      flowEnded = Date.now();
    } catch (e) {
      const endedAt = profEnded;
      profAbort.abort(); // a failed flow must not wait out the whole capture
      if (endedAt === undefined || sceneAt === undefined || !(e instanceof RunnerError && e.code === 'flow_failed')) throw e;
      // The profile ended under the flow, so the flow's own error is only what it saw of that.
      await capture; // a capture that broke says why itself
      if (exitedEarly(endedAt)) throw exited(endedAt);
      // With most of the profile to itself, the flow would fail the same way again: no retry for that.
      const late = endedAt - sceneAt < profileSeconds * 800;
      throw new RunnerError(late ? 'profile_too_short' : 'flow_failed', `the ${profileSeconds} s profile ended first${late ? ', after a late scene' : ': raise profileSeconds if the content does play'} (${e.message})`);
    } finally {
      await capture.catch(() => {}); // never leave the capture streaming behind a failure
    }
    await capture;
    if (profEnded === undefined || profEnded < flowEnded) {
      // The stream ended before its time while the flow still ran: the channel exited (a crash).
      // A retry would only crash again.
      if (profEnded !== undefined && exitedEarly(profEnded)) throw exited(profEnded);
      // A flow longer than the profile fails the same way every time: no retry for that.
      if (flowEnded - sceneAt >= profileSeconds * 1000) {
        throw new RunnerError('bad_input', `the flow alone takes ${Math.round((flowEnded - sceneAt) / 1000)} s: raise profileSeconds (now ${profileSeconds})`);
      }
      throw new RunnerError('profile_too_short', `the scene came up too late for the ${profileSeconds} s profile to cover the flow`);
    }
    return bsprofPath;
  };

  /** One build and repeat: the profile, then the Resource Monitor session. */
  const measure = async (build: 'base' | 'head', name: string) => {
    const bsprofPath = profileSeconds > 0 ? await profileFlow(build, name) : undefined;

    // Resource Monitor: the plain install, with the flow looping until the session is saved.
    await install(variants[build].plain, `${name}-plain.zip`, typicalTryMs(0, rrmSeconds));
    await run(launch);
    await waitForScene();
    const rrmPath = path.join(o.outDir, `${name}.rrm.json`);
    let endedAt: number | undefined;
    const rrmAbort = new AbortController();
    const session = rrm({ target: o.target, outFile: rrmPath, seconds: rrmSeconds, panels: [...RRM_PANELS], channelId, signal: rrmAbort.signal }).finally(() => {
      endedAt = now();
    });
    session.catch(() => {});
    const fromMs = now();
    // Start times come from here, never from the profiler install, which runs slower.
    // The last loop runs to its end: unlike the profiler capture, this one never closes the channel.
    // Every loop must end with the channel still in front: keys, waits and links also succeed on the Home
    // screen, and a channel that crashed uses less of everything, so it would compare as better.
    // ponytail: a crash is noticed at the end of its loop, after a polling step's timeout if it has one; to
    // notice it at once, watch query/active-app during the loop and abort the flow.
    const loops: Metrics[] = [];
    try {
      // The pause lets timers run between loops, so a flow that never waits can't starve the capture.
      do {
        const loop = await run(flow);
        const front = await otherAppInFront();
        if (front !== undefined) throw exitedInLoop(front);
        loops.push(loop.metrics);
        await sleep(100);
      } while (endedAt === undefined);
    } catch (e) {
      rrmAbort.abort(); // a failed flow must not wait out the whole session
      if (e instanceof RunnerError && e.code === 'flow_failed') {
        // The flow may have failed only because the channel was gone.
        const front = await otherAppInFront().catch(() => undefined);
        if (front !== undefined) throw exitedInLoop(front, e);
      }
      throw e;
    } finally {
      await session.catch(() => {}); // never leave a capture running behind a failed flow
    }
    const s = await session;
    const window = { fromMs, toMs: endedAt ?? now() };
    const file = readOrEmpty(s.path);
    // An unflushed file ends at an earlier save while the window runs on: count no panel, so the report fails.
    const metrics = { ...(bsprofPath === undefined ? {} : bsprofMetrics(readOrEmpty(bsprofPath))), ...(s.flushed ? rrmMetrics(file, window) : {}), ...Object.fromEntries(starts.map((m) => [m, median(loops.map((l) => l[m]))])) };
    const panelCounts = s.flushed ? rrmPanelCounts(file, window) : Object.fromEntries(RRM_PANELS.map((p) => [p, 0]));
    return { bsprofPath, s, window, metrics, panelCounts };
  };

  const records: RepeatRecord[] = [];
  let longestMs = 0;
  // An estimate of a whole build and repeat, not a bound (the last flow loop can run on): the profile, the
  // Resource Monitor session with its longest flush wait (`FLUSH_WAIT_S`), and for each install (a second
  // one only for a profile) a scene wait and 60 s for the install, the launch, 503 retries and polling.
  const installs = profileSeconds > 0 ? 2 : 1;
  const fullTryMs = (profileSeconds + rrmSeconds + FLUSH_WAIT_S + 60 * installs) * 1000 + installs * sceneTimeoutMs;
  // A Cloud Device just booted sometimes runs no BrightScript on its first launches (live runs
  // 47384032816 and 47409287084): warm it up once, without the profiler, before measuring anything.
  // Room to keep after the warm-up: one repeat of both builds, so the report can come out at all.
  const keepMs = 2 * typicalTryMs(profileSeconds, rrmSeconds);
  const leavesTooLittle = () => o.deadlineMs !== undefined && now() + keepMs > o.deadlineMs;
  if (warmUpMs > 0) {
    if (leavesTooLittle()) throw new RunnerError('out_of_time', 'one repeat of both builds no longer fits before the deadline');
    await install(variants.base.warmUp, 'warm-up.zip', keepMs);
    // A stalled launch has never shown its scene by waiting longer; only a fresh launch has (live run
    // 47385734270). So: launch, wait up to sceneTimeoutMs, and if no scene, Home and launch again,
    // within warmUpMs, and never past the point where one repeat of both builds would no longer fit.
    // Elapsed time on the real clock, like the scene wait (`now` may be a test's frozen clock); the
    // room before `deadlineMs` on the `now` clock, which the deadline belongs to.
    const started = Date.now();
    const roomMs = o.deadlineMs === undefined ? Infinity : o.deadlineMs - now() - keepMs;
    const budgetMs = Math.max(1, Math.min(warmUpMs, roomMs));
    let launches = 0;
    let launchFailures = 0;
    for (;;) {
      launches++;
      try {
        await run(launch);
        await waitForScene(Math.max(1, Math.min(sceneTimeoutMs, budgetMs - (Date.now() - started))));
        break;
      } catch (e) {
        if (!(e instanceof RunnerError && (e.code === 'scene_timeout' || e.code === 'flow_failed'))) throw e;
        // A failed launch step may be boot-time flakiness, but a refused launch or a wrong channel id
        // fails every time: allow it 2 more tries, then pass the failure on as it is.
        if (e.code === 'flow_failed' && ++launchFailures > 2) throw e;
        // A relaunch needs room for its launch step (up to 30 s) and the probes after it: with less
        // left, end here rather than run past the budget.
        if (budgetMs - (Date.now() - started) < Math.min(sceneTimeoutMs, 45_000)) {
          if (e.code === 'flow_failed') throw e;
          if (budgetMs < warmUpMs) {
            throw new RunnerError('out_of_time', `the warm-up was cut at ${Math.round(budgetMs / 1000)} s by the deadline after ${launches} launches (${e.message})`);
          }
          throw new RunnerError('scene_timeout', `the warm-up showed no scene in ${Math.round(warmUpMs / 1000)} s and ${launches} launches (${e.message})`);
        }
        log('warm-up retry', { launches, reason: e.message });
        // Through runFlow, so a key press that never answers is cut by its call timeout.
        const home = await runFlow(o.device, { name: 'home', steps: [{ press: 'Home' }] });
        if (!home.ok) log('warm-up home failed', { error: home.steps.find((x) => x.error)?.error ?? 'unknown' });
        await sleep(1000);
      }
    }
    log('warm-up', { seconds: Math.round((Date.now() - started) / 1000), launches });
  }
  for (let i = 0; i < repeats; i++) {
    const order: ('base' | 'head')[] = i % 2 === 0 ? ['base', 'head'] : ['head', 'base'];
    for (const build of order) {
      const name = `${build}-${i + 1}`;
      const began = now();
      if (o.deadlineMs !== undefined && began + longestMs > o.deadlineMs) {
        throw new RunnerError('out_of_time', `${name} would end after the deadline (the longest build and repeat so far took ${Math.round(longestMs / 1000)} s)`);
      }
      // A Cloud Device sometimes stalls a launch (no scene, or a scene too late for the profile):
      // install and try once more, if the deadline leaves room.
      let m: Awaited<ReturnType<typeof measure>>;
      let tried: number;
      for (let attempt = 1; ; attempt++) {
        tried = now();
        lostMs = 0;
        try {
          m = await measure(build, name);
          break;
        } catch (e) {
          const stalled = e instanceof RunnerError && (e.code === 'scene_timeout' || e.code === 'profile_too_short');
          if (attempt >= 2 || !stalled) throw e;
          // A stall fails early, so its own length says little: assume a whole build and repeat.
          const needMs = Math.max(longestMs, fullTryMs);
          if (o.deadlineMs !== undefined && now() + needMs > o.deadlineMs) {
            throw new RunnerError('out_of_time', `${name} stalled (${e.message}) and a second try would end after the deadline`);
          }
          log('retry', { build, repeat: i + 1, reason: e.message });
        }
      }
      const { bsprofPath, s, window, metrics, panelCounts } = m;
      const record: RepeatRecord = { build, repeat: i + 1, bsprofPath, rrmPath: s.path, rrmFlushed: s.flushed, window, metrics, panelCounts };
      records.push(record);
      o.onRepeat?.(record);
      longestMs = Math.max(longestMs, now() - tried - lostMs); // the try that worked, without a stalled one before it or failed installs
      log('repeat', { build, repeat: i + 1, flushed: s.flushed, seconds: Math.round((now() - began) / 1000), panelCounts });
    }
  }

  const side = (b: 'base' | 'head') => records.filter((r) => r.build === b).map((r) => ({ metrics: r.metrics, panelCounts: r.panelCounts }));
  const report = buildReport({
    base: side('base'),
    head: side('head'),
    thresholdPct,
    expected: [...(profileSeconds > 0 ? BSPROF_METRICS : []), ...starts],
    reportOnly,
    ...(o.rceStartedAtMs === undefined ? {} : { rceMinutes: Math.round((now() - o.rceStartedAtMs) / 600) / 100 }),
  });
  return { report, repeats: records };
}
