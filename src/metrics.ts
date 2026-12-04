import { analyzeCpu, analyzeMemory, buildHeaderInfo, buildParseStats, parseBsprof } from 'bsprof-cli';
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
type Stat = 'median' | 'renderMedian' | 'peak' | 'sum';
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const groupSum = (s: Sample, field: string): number | undefined => {
  if (!Array.isArray(s.groups)) return NaN;
  let total = 0;
  for (const g of s.groups) {
    const v = num(g?.[field]);
    if (v === undefined) return NaN; // a broken group makes the whole sample bad, not empty
    total += v;
  }
  return total;
};

// [metric prefix, `session.live` key, value of one sample, stats]. The metric name ends in `_median`
// (`median`, `renderMedian`) or `_peak`; a `sum` is a total over the session and adds no suffix.
const RRM_SERIES: ReadonlyArray<readonly [string, string, (s: Sample) => unknown, readonly Stat[]]> = [
  ['rrm_memory_used_bytes', 'channel_system_memory_usage', (s) => s.used, ['median', 'peak']],
  ['rrm_memory_anon_bytes', 'channel_system_memory_usage', (s) => s.anon, ['peak']],
  ['rrm_cpu_pct', 'channel_cpu_usage', (s) => s.total, ['median', 'peak']],
  ['rrm_texture_bytes', 'channel_graphics_memory_usage', (s) => s.texture, ['peak']],
  ['rrm_nodes', 'channel_graph_metrics', (s) => s.total_nodes, ['peak']],
  ['rrm_nodes_bytes', 'channel_graph_metrics', (s) => s.total_memory, ['peak']],
  ['rrm_fps', 'graphics_rendering_frame_rate', (s) => s.fps, ['renderMedian']],
  ['rrm_registry_bytes', 'registry_usage', (s) => s.used, ['peak']],
  ['rrm_rendezvous_count', 'sgrendezvous', (s) => s.count, ['sum']],
  ['rrm_rendezvous_time', 'sgrendezvous', (s) => s.total_time, ['sum']],
  ['rrm_bs_objects', 'bs_objects', (s) => groupSum(s, 'objects_count'), ['peak']],
  ['rrm_bs_objects_bytes', 'bs_objects', (s) => groupSum(s, 'objects_memory'), ['peak']],
];

/**
 * Median, peak or total per panel of a Roku Resource Monitor session file. Samples with no value
 * (the panel reports `null` while idle) are left out. A series that is missing, not an array, too
 * long, or holds a sample with a value that is not a number is skipped, so `compare()` lists its
 * metrics as missing. Frame rate counts only samples that rendered frames (0 if none did). Medians and totals cover
 * the whole file (about 60 s: headless Resource Monitor saves on a 60 s timer).
 */
export function rrmMetrics(buf: Buffer): Metrics {
  let live: unknown;
  try {
    if (buf.length > MAX_JSON_BYTES) return {};
    live = JSON.parse(buf.toString('utf8'))?.session?.live;
  } catch {
    return {};
  }
  if (typeof live !== 'object' || live === null || Array.isArray(live)) return {};
  const out: Metrics = {};
  for (const [name, key, pick, stats] of RRM_SERIES) {
    const series = Object.hasOwn(live, key) ? (live as Record<string, unknown>)[key] : undefined;
    if (!Array.isArray(series) || series.length > MAX_SAMPLES) continue;
    const values: number[] = [];
    let bad = false;
    for (const s of series) {
      const raw = typeof s === 'object' && s !== null && !Array.isArray(s) ? pick(s as Sample) : 'bad';
      if (raw === null || raw === undefined) continue;
      const v = num(raw);
      if (v === undefined) { bad = true; break; }
      values.push(v);
    }
    if (bad || values.length === 0) continue;
    for (const stat of stats) {
      const [metric, v] =
        stat === 'median' ? [`${name}_median`, median(values)]
        : stat === 'renderMedian' ? [`${name}_median`, renderMedian(values)]
        : stat === 'peak' ? [`${name}_peak`, values.reduce((a, b) => Math.max(a, b))]
        : [name, values.reduce((a, b) => a + b, 0)];
      // Huge finite samples can still overflow a total or a median to Infinity, which compare() refuses.
      if (Number.isFinite(v)) out[metric] = v;
    }
  }
  return out;
}
