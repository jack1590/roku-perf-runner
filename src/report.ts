import { RunnerError } from './errors.js';
import { HIGHER_IS_BETTER, RRM_PANEL_METRICS, type Metrics } from './metrics.js';
import { compare, type Row, type Samples } from './stats.js';

/** One repeat of one build: its metrics, and how many Resource Monitor samples each panel had in the flow window. */
export interface RepeatResult {
  metrics: Metrics;
  panelCounts?: Record<string, number>;
}

export interface ReportInput {
  base: RepeatResult[];
  head: RepeatResult[];
  thresholdPct: number;
  /** Cloud Device minutes the comparison used, for the report. */
  rceMinutes?: number;
  /** Metrics that must be there: any one absent from a repeat is `missing`, even if both builds lack it. */
  expected?: readonly string[];
  /** Metrics to show without a verdict, with the reason (one line, up to 200 characters). Still owed: a missing one fails. */
  reportOnly?: Readonly<Record<string, string>>;
}

/** A report-only metric: the medians and the change, and why it gets no verdict. */
export interface ReportOnlyRow {
  metric: string;
  base: number;
  head: number;
  deltaPct: number;
  reason: string;
}

export interface Report {
  /** False when any metric is `worse` or `missing`, or none was compared: a gate can't vouch for a build it could not measure. */
  ok: boolean;
  thresholdPct: number;
  repeats: { base: number; head: number };
  /** Gated metrics only. */
  rows: Row[];
  reportOnly: ReportOnlyRow[];
  missing: string[];
  /** In-window sample counts per panel, one per repeat. */
  panels: Record<string, { base: number[]; head: number[] }>;
  rceMinutes?: number;
}

// Metric names go into Markdown tables and object keys: keep them plain.
const NAME = /^(?!__proto__$)[A-Za-z0-9_.-]{1,64}$/; // `__proto__` would vanish as an object key
const PANELS = new Set(Object.keys(RRM_PANEL_METRICS));

// A reason goes into a Markdown table cell: one visible line, nothing that ends the cell or opens markup.
const REASON = /^(?=.*\S)[^|\r\n`<>]{1,200}$/;

/**
 * Checks a `reportOnly` map and returns it as a Map of its own enumerable entries, the only ones
 * checked. Throws `bad_input` for anything else.
 */
export function checkReportOnly(x: unknown): Map<string, string> {
  if (typeof x !== 'object' || x === null || Array.isArray(x) ||
    !Object.entries(x).every(([k, v]) => NAME.test(k) && typeof v === 'string' && REASON.test(v))) {
    throw new RunnerError('bad_input', 'reportOnly maps plain metric names to a one-line reason of 1..200 visible characters, without |, backticks, < or >');
  }
  return new Map(Object.entries(x as Record<string, string>));
}

function check(side: string, repeats: unknown): RepeatResult[] {
  if (!Array.isArray(repeats) || repeats.length === 0) throw new RunnerError('bad_input', `${side} needs at least one repeat`);
  for (const r of repeats) {
    const m = r?.metrics;
    const c = r?.panelCounts;
    const ok =
      typeof m === 'object' && m !== null && !Array.isArray(m) &&
      Object.entries(m).every(([k, v]) => NAME.test(k) && Number.isFinite(v)) &&
      (c === undefined || (typeof c === 'object' && c !== null && !Array.isArray(c) &&
        Object.entries(c).every(([k, n]) => PANELS.has(k) && Number.isInteger(n) && (n as number) >= 0)));
    if (!ok) throw new RunnerError('bad_input', `${side}: each repeat needs finite metrics with plain names (${NAME}), and panel counts that are whole, non-negative and keyed by RRM_PANEL_METRICS panels`);
  }
  return repeats;
}

/**
 * Compares the repeats of two builds. A metric is compared only if every repeat of both builds has
 * it, and, for a Resource Monitor metric, its panel has samples in the flow window in every repeat
 * (a repeat with no `panelCounts`, or no count for the panel, counts 0). Anything else is `missing`.
 */
export function buildReport(input: ReportInput): Report {
  const base = check('base', input?.base);
  const head = check('head', input?.head);
  const all = [...base, ...head];
  if (input.rceMinutes !== undefined && !(Number.isFinite(input.rceMinutes) && input.rceMinutes >= 0)) {
    throw new RunnerError('bad_input', 'rceMinutes must be a finite number >= 0');
  }

  const expected = input.expected ?? [];
  if (!Array.isArray(expected) || !expected.every((n) => typeof n === 'string' && NAME.test(n))) {
    throw new RunnerError('bad_input', `expected must be a list of plain metric names (${NAME})`);
  }
  const reportOnly = checkReportOnly(input.reportOnly === undefined ? {} : input.reportOnly);
  const names = new Set([...all.flatMap((r) => Object.keys(r.metrics)), ...expected, ...reportOnly.keys()]);
  const missing = new Set<string>();
  for (const n of names) if (!all.every((r) => Object.hasOwn(r.metrics, n))) missing.add(n);

  // A panel in play (counted, or one of its metrics given) owes all its metrics, each with samples
  // in the flow window in every repeat. No count is 0.
  const panels: Report['panels'] = {};
  for (const [panel, metrics] of Object.entries(RRM_PANEL_METRICS)) {
    if (!metrics.some((m) => names.has(m)) && !all.some((r) => r.panelCounts && Object.hasOwn(r.panelCounts, panel))) continue;
    const counts = (rs: RepeatResult[]) => rs.map((r) => (r.panelCounts && Object.hasOwn(r.panelCounts, panel) ? r.panelCounts[panel] : 0));
    panels[panel] = { base: counts(base), head: counts(head) };
    const empty = [...panels[panel].base, ...panels[panel].head].includes(0);
    for (const m of metrics) {
      names.add(m);
      if (empty || !all.every((r) => Object.hasOwn(r.metrics, m))) missing.add(m);
    }
  }

  const samples = (rs: RepeatResult[]): Samples => {
    const out: Samples = {};
    for (const n of names) if (!missing.has(n)) out[n] = rs.map((r) => r.metrics[n]);
    return out;
  };
  const compared = compare(samples(base), samples(head), { thresholdPct: input.thresholdPct, higherIsBetter: HIGHER_IS_BETTER }).rows;
  const rows = compared.filter((r) => !reportOnly.has(r.metric));
  const info = compared
    .filter((r) => reportOnly.has(r.metric))
    .map(({ metric, base: b, head: h, deltaPct }) => ({ metric, base: b, head: h, deltaPct, reason: reportOnly.get(metric) as string }));
  return {
    ok: rows.length > 0 && missing.size === 0 && rows.every((r) => r.verdict !== 'worse'),
    thresholdPct: input.thresholdPct,
    repeats: { base: base.length, head: head.length },
    rows,
    reportOnly: info,
    missing: [...missing].sort(),
    panels,
    ...(input.rceMinutes === undefined ? {} : { rceMinutes: input.rceMinutes }),
  };
}

// Three decimals for ordinary numbers; three significant digits below 1, so small means don't print
// as 0; huge numbers as they are, since rounding them overflows to Infinity.
const num = (n: number) =>
  String(Math.abs(n) >= 1e12 ? n : Math.abs(n) >= 1 || n === 0 ? Math.round(n * 1000) / 1000 : Number(n.toPrecision(3)));
const delta = (d: number) => (d === Infinity ? '+∞' : d === -Infinity ? '-∞' : `${d > 0 ? '+' : ''}${d.toFixed(2)}`);

/** The report as Markdown, for a CI summary or a PR comment. Worse rows come first. */
export function reportMarkdown(r: Report): string {
  const worse = r.rows.filter((x) => x.verdict === 'worse').length;
  const order = { worse: 0, better: 1, same: 2 } as const;
  const rows = [...r.rows].sort((a, b) => order[a.verdict] - order[b.verdict] || a.metric.localeCompare(b.metric));
  const out = [
    `**${r.ok ? 'PASS' : 'FAIL'}**: ${worse} worse, ${r.missing.length} missing (threshold ${r.thresholdPct} %, ${r.repeats.base} base and ${r.repeats.head} head repeats)`,
    '',
    '| Metric | Base | Head | Δ % | Verdict |',
    '|---|---|---|---|---|',
    ...rows.map((x) => `| ${x.metric} | ${num(x.base)} | ${num(x.head)} | ${delta(x.deltaPct)} | ${x.verdict} |`),
  ];
  if (r.reportOnly?.length) {
    out.push('', 'Report only, not gated:', '', '| Metric | Base | Head | Δ % | Why |', '|---|---|---|---|---|');
    for (const x of r.reportOnly) out.push(`| ${x.metric} | ${num(x.base)} | ${num(x.head)} | ${delta(x.deltaPct)} | ${x.reason} |`);
  }
  if (r.missing.length) out.push('', `Missing: ${r.missing.map((m) => `\`${m}\``).join(', ')}`);
  const panels = Object.entries(r.panels);
  if (panels.length) {
    out.push('', 'Panel samples in the flow window, per repeat:', '', '| Panel | Base | Head |', '|---|---|---|');
    for (const [p, c] of panels) out.push(`| ${p} | ${c.base.join(', ')} | ${c.head.join(', ')} |`);
  }
  if (r.rceMinutes !== undefined) out.push('', `RCE minutes used: ${num(r.rceMinutes)}`);
  return out.join('\n') + '\n';
}
