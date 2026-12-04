import { analyzeCpu, analyzeMemory, buildHeaderInfo, buildParseStats, parseBsprof } from 'bsprof-cli';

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
