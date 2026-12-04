import { RunnerError } from './errors.js';

/** Samples per metric, for example `{ launch_ms: [1000, 1100] }`. */
export type Samples = Record<string, number[]>;

export type Verdict = 'better' | 'worse' | 'same';

export interface Row {
  metric: string;
  base: number;
  head: number;
  /** Change from base in percent. ±Infinity when base is 0 (JSON writes it as null). */
  deltaPct: number;
  verdict: Verdict;
}

export interface CompareOptions {
  /** A change of at most this many percent counts as `same`. */
  thresholdPct: number;
  /** Metrics where a bigger number is better (fps). Every other metric: smaller is better. */
  higherIsBetter?: readonly string[];
}

export function median(xs: number[]): number {
  if (!Array.isArray(xs) || xs.length === 0 || !xs.every(Number.isFinite)) throw new RunnerError('bad_input', 'median needs finite numbers');
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function medianOf(samples: Samples, metric: string, side: string): number {
  try {
    return median(samples[metric]);
  } catch {
    throw new RunnerError('bad_input', `${metric} (${side}): samples must be a non-empty array of finite numbers`);
  }
}

/** Compares the medians of two builds. Metrics only one side has are listed in `missing`. */
export function compare(base: Samples, head: Samples, opts: CompareOptions): { rows: Row[]; missing: string[] } {
  const { thresholdPct } = opts;
  if (!(Number.isFinite(thresholdPct) && thresholdPct >= 0)) throw new RunnerError('bad_input', 'thresholdPct must be a finite number >= 0');
  for (const [side, m] of [['base', base], ['head', head]] as const) {
    if (typeof m !== 'object' || m === null || Array.isArray(m)) throw new RunnerError('bad_input', `${side} must be an object of metric samples`);
  }
  const higher = new Set(opts.higherIsBetter ?? []);
  const names = [...new Set([...Object.keys(base), ...Object.keys(head)])].sort();
  const rows: Row[] = [];
  const missing: string[] = [];
  for (const metric of names) {
    if (!(Object.hasOwn(base, metric) && Object.hasOwn(head, metric))) {
      missing.push(metric);
      continue;
    }
    const b = medianOf(base, metric, 'base');
    const h = medianOf(head, metric, 'head');
    const deltaPct = b === 0 ? (h === 0 ? 0 : h > 0 ? Infinity : -Infinity) : ((h - b) * 100) / Math.abs(b);
    const improved = higher.has(metric) ? deltaPct > 0 : deltaPct < 0;
    // The slack absorbs float rounding: 1.2 -> 1.26 computes as 5.000000000000004 %.
    const verdict: Verdict = Math.abs(deltaPct) <= thresholdPct + 1e-9 ? 'same' : improved ? 'better' : 'worse';
    rows.push({ metric, base: b, head: h, deltaPct, verdict });
  }
  return { rows, missing };
}
