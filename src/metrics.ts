import { analyzeCpu, analyzeMemory, buildHeaderInfo, buildParseStats, parseBsprof } from 'bsprof-cli';
import { RunnerError } from './errors.js';
import { median } from './stats.js';

/** One number per metric name, from one capture. `compare()` takes arrays of these per build. */
export type Metrics = Record<string, number>;

/**
 * Totals from a `.bsprof` file: CPU time (µs), calls and memory. Gives `{}` when the file is not a
 * complete profile (refused, parse errors, or never closed by the device: its totals come last),
 * so `compare()` reports the metrics as missing instead of comparing partial numbers.
 */
export function bsprofMetrics(buf: Buffer): Metrics {
  try {
    const profile = parseBsprof(buf);
    if (buildParseStats(profile).errors > 0 || !(buildHeaderInfo(profile).duration > 0)) return {};
    const cpu = analyzeCpu(profile, { top: 0 }).summary;
    const mem = analyzeMemory(profile, { top: 0 }).summary;
    const out: Metrics = {
      bsprof_cpu_us: cpu.totalCpuTime,
      bsprof_calls: cpu.totalCallCount,
      bsprof_alloc_bytes: mem.totalAllocBytes,
      bsprof_alloc_count: mem.totalAllocCount,
      bsprof_retained_bytes: mem.totalRetainedBytes,
    };
    return Object.values(out).every(Number.isFinite) ? out : {};
  } catch {
    return {};
  }
}

/**
 * Metrics that measure a Cloud Device's history rather than the build, with the reason: `compareBuilds`
 * reports them without a verdict by default. Pass `reportOnly: {}` to gate them again.
 */
export const RCE_REPORT_ONLY: Readonly<Record<string, string>> = Object.freeze({
  rrm_texture_bytes_peak: 'grows about 2.2 MB with every repeat on a Cloud Device, whatever the build',
});

/** Metrics where a bigger number is better. Pass to `compare()` as `higherIsBetter`. */
export const HIGHER_IS_BETTER: readonly string[] = ['rrm_fps_median'];

// A one-hour session is about 3 MB and 3,600 samples per series. Anything far past that is not ours.
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const MAX_SAMPLES = 86_400;

type Sample = Record<string, unknown>;
// A still screen renders 0 frames, which says nothing about how smooth rendering is: take the median
// of the samples that rendered. A session that never rendered gives 0, so compare() reports it as worse.
const renderMedian = (xs: number[]): number => {
  const rendered = xs.filter((x) => x > 0);
  return rendered.length ? median(rendered) : 0;
};
type Stat = 'median' | 'renderMedian' | 'peak' | 'mean';
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const groupSum = (s: Sample, field: string): number | undefined => {
  // A sample with no `groups` is an idle one (no value); `groups` that is not a list is broken.
  if (s.groups === undefined || s.groups === null) return undefined;
  if (!Array.isArray(s.groups)) return NaN;
  let total = 0;
  for (const g of s.groups) {
    const v = num(g?.[field]);
    if (v === undefined) return NaN; // a broken group makes the whole sample bad, not empty
    total += v;
  }
  return total;
};

// [panel, metric prefix, `session.live` key, value of one sample, stats]. The metric name ends in
// `_median` (`median`, `renderMedian`), `_peak` or `_mean`. Panels use roku-perf's `RRM_PANELS` names.
const RRM_SERIES: ReadonlyArray<readonly [string, string, string, (s: Sample) => unknown, readonly Stat[]]> = [
  ['memory', 'rrm_memory_used_bytes', 'channel_system_memory_usage', (s) => s.used, ['median', 'peak']],
  ['memory', 'rrm_memory_anon_bytes', 'channel_system_memory_usage', (s) => s.anon, ['peak']],
  ['cpu', 'rrm_cpu_pct', 'channel_cpu_usage', (s) => s.total, ['median', 'peak']],
  ['graphics_memory', 'rrm_texture_bytes', 'channel_graphics_memory_usage', (s) => s.texture, ['peak']],
  ['scenegraph_nodes', 'rrm_nodes', 'channel_graph_metrics', (s) => s.total_nodes, ['peak']],
  ['scenegraph_nodes', 'rrm_nodes_bytes', 'channel_graph_metrics', (s) => s.total_memory, ['peak']],
  ['frame_rate', 'rrm_fps', 'graphics_rendering_frame_rate', (s) => s.fps, ['renderMedian']],
  ['registry_usage', 'rrm_registry_bytes', 'registry_usage', (s) => s.used, ['peak']],
  // Per sample, not a total: a total would grow with the window, which differs between repeats.
  ['sgrendezvous', 'rrm_rendezvous_count', 'sgrendezvous', (s) => s.count, ['mean']],
  ['sgrendezvous', 'rrm_rendezvous_time', 'sgrendezvous', (s) => s.total_time, ['mean']],
  ['object_byte_count', 'rrm_bs_objects', 'bs_objects', (s) => groupSum(s, 'objects_count'), ['peak']],
  ['object_byte_count', 'rrm_bs_objects_bytes', 'bs_objects', (s) => groupSum(s, 'objects_memory'), ['peak']],
];
const metricName = (prefix: string, stat: Stat) => `${prefix}_${stat === 'renderMedian' ? 'median' : stat}`;

/** The metrics `rrmMetrics` gives for each Resource Monitor panel, by roku-perf's `RRM_PANELS` names. */
export const RRM_PANEL_METRICS: Readonly<Record<string, readonly string[]>> = (() => {
  const out: Record<string, string[]> = {};
  for (const [panel, prefix, , , stats] of RRM_SERIES) (out[panel] ??= []).push(...stats.map((st) => metricName(prefix, st)));
  return out;
})();

/** Epoch milliseconds, both ends inclusive: only samples whose `timestamp` falls inside count. */
export interface SampleWindow {
  fromMs: number;
  toMs: number;
}

function checkWindow(w: SampleWindow | undefined): void {
  if (w !== undefined && !(Number.isFinite(w?.fromMs) && Number.isFinite(w?.toMs) && w.fromMs <= w.toMs)) {
    throw new RunnerError('bad_input', 'window needs finite fromMs <= toMs');
  }
}

function parseLive(buf: Buffer): Record<string, unknown> | undefined {
  try {
    if (buf.length > MAX_JSON_BYTES) return undefined;
    const live: unknown = JSON.parse(buf.toString('utf8'))?.session?.live;
    return typeof live === 'object' && live !== null && !Array.isArray(live) ? (live as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The values of one series inside the window; `undefined` when the series is missing, too long or broken. */
function seriesValues(live: Record<string, unknown>, key: string, pick: (s: Sample) => unknown, w: SampleWindow | undefined): number[] | undefined {
  const series = Object.hasOwn(live, key) ? live[key] : undefined;
  if (!Array.isArray(series) || series.length > MAX_SAMPLES) return undefined;
  const values: number[] = [];
  for (const s of series) {
    const sample = typeof s === 'object' && s !== null && !Array.isArray(s) ? (s as Sample) : undefined;
    if (w) {
      const t = num(sample?.timestamp);
      if (t === undefined || t < w.fromMs || t > w.toMs) continue;
    }
    const raw = sample ? pick(sample) : 'bad';
    if (raw === null || raw === undefined) continue;
    const v = num(raw);
    if (v === undefined) return undefined;
    values.push(v);
  }
  return values;
}

/**
 * Median, peak or mean per sample for each panel of a Roku Resource Monitor session file, optionally
 * only from the samples inside `window`. Samples with no value (the panel reports `null` while idle)
 * are left out, and samples outside the window are not read. A series that is missing, not an array,
 * too long, or holds a sample in the window whose value is not a number is skipped, so `compare()`
 * lists its metrics as missing. Frame rate counts only samples that rendered frames (0 if none did).
 * Without a window, every stat covers the whole file (about 60 s: headless Resource Monitor saves on
 * a 60 s timer).
 */
export function rrmMetrics(buf: Buffer, window?: SampleWindow): Metrics {
  checkWindow(window);
  const live = parseLive(buf);
  if (!live) return {};
  const out: Metrics = {};
  for (const [, name, key, pick, stats] of RRM_SERIES) {
    const values = seriesValues(live, key, pick, window);
    if (!values?.length) continue;
    for (const stat of stats) {
      const v =
        stat === 'median' ? median(values)
        : stat === 'renderMedian' ? renderMedian(values)
        : stat === 'peak' ? values.reduce((a, b) => Math.max(a, b))
        : values.reduce((a, b) => a + b, 0) / values.length;
      const metric = metricName(name, stat);
      // Huge finite samples can still overflow a mean or a median to Infinity, which compare() refuses.
      if (Number.isFinite(v)) out[metric] = v;
    }
  }
  return out;
}

// The series that stands for each panel when counting samples: the panel's first row in RRM_SERIES.
const PANEL_SERIES: Readonly<Record<string, readonly [string, (s: Sample) => unknown]>> = (() => {
  const out: Record<string, readonly [string, (s: Sample) => unknown]> = {};
  for (const [panel, , key, pick] of RRM_SERIES) out[panel] ??= [key, pick];
  return out;
})();

/**
 * How many samples with a value each Resource Monitor panel has, inside `window` if given. A panel
 * that is missing or broken counts 0. Pass the counts to `buildReport` with the metrics.
 */
export function rrmPanelCounts(buf: Buffer, window?: SampleWindow): Record<string, number> {
  checkWindow(window);
  const live = parseLive(buf);
  const out: Record<string, number> = {};
  for (const [panel, [key, pick]] of Object.entries(PANEL_SERIES)) out[panel] = (live && seriesValues(live, key, pick, window)?.length) || 0;
  return out;
}
