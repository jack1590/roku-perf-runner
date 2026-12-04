import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildReport, reportMarkdown, type RepeatResult } from '../src/report.js';
import { RRM_PANEL_METRICS, RCE_REPORT_ONLY } from '../src/metrics.js';
import { RunnerError } from '../src/errors.js';

const full = { cpu: 10 };
const rep = (metrics: Record<string, number>, panelCounts?: Record<string, number>): RepeatResult => ({ metrics, panelCounts });

test('RRM_PANEL_METRICS maps each panel to the metric names rrmMetrics gives for it', () => {
  assert.deepEqual(RRM_PANEL_METRICS.cpu, ['rrm_cpu_pct_median', 'rrm_cpu_pct_peak']);
  assert.deepEqual(RRM_PANEL_METRICS.frame_rate, ['rrm_fps_median']);
  assert.equal(Object.keys(RRM_PANEL_METRICS).length, 8);
});

test('buildReport: the same numbers on both builds pass, every row same', () => {
  const r = buildReport({
    base: [rep({ bsprof_cpu_us: 100, rrm_cpu_pct_median: 4, rrm_cpu_pct_peak: 5 }, full), rep({ bsprof_cpu_us: 102, rrm_cpu_pct_median: 4, rrm_cpu_pct_peak: 5 }, full)],
    head: [rep({ bsprof_cpu_us: 101, rrm_cpu_pct_median: 4, rrm_cpu_pct_peak: 5 }, full), rep({ bsprof_cpu_us: 100, rrm_cpu_pct_median: 4, rrm_cpu_pct_peak: 5 }, full)],
    thresholdPct: 5,
    rceMinutes: 7.5,
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.rows.map((x) => x.verdict), ['same', 'same', 'same']);
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.repeats, { base: 2, head: 2 });
  assert.deepEqual(r.panels.cpu, { base: [10, 10], head: [10, 10] });
  assert.equal(r.rceMinutes, 7.5);
});

test('buildReport: a worse metric fails; frame rate counts higher as better', () => {
  const r = buildReport({
    base: [rep({ bsprof_cpu_us: 100, rrm_fps_median: 60 }, { frame_rate: 5 })],
    head: [rep({ bsprof_cpu_us: 150, rrm_fps_median: 70 }, { frame_rate: 5 })],
    thresholdPct: 5,
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.rows.map((x) => [x.metric, x.verdict]), [['bsprof_cpu_us', 'worse'], ['rrm_fps_median', 'better']]);
});

test('buildReport: a metric absent from any repeat is missing and fails', () => {
  const r = buildReport({
    base: [rep({ a: 1, b: 1 }), rep({ a: 1, b: 1 })],
    head: [rep({ a: 1, b: 1 }), rep({ a: 1 })],
    thresholdPct: 5,
  });
  assert.deepEqual(r.rows.map((x) => x.metric), ['a']);
  assert.deepEqual(r.missing, ['b']);
  assert.equal(r.ok, false);
});

test('buildReport: a panel with no samples in one repeat drops its metrics on both builds', () => {
  const r = buildReport({
    base: [rep({ rrm_cpu_pct_median: 4, rrm_cpu_pct_peak: 5, rrm_registry_bytes_peak: 9 }, { cpu: 12, registry_usage: 2 })],
    head: [rep({ rrm_cpu_pct_median: 4, rrm_cpu_pct_peak: 5, rrm_registry_bytes_peak: 9 }, { cpu: 0, registry_usage: 2 })],
    thresholdPct: 5,
  });
  assert.deepEqual(r.rows.map((x) => x.metric), ['rrm_registry_bytes_peak']);
  assert.deepEqual(r.missing, ['rrm_cpu_pct_median', 'rrm_cpu_pct_peak']);
  assert.equal(r.ok, false);
});

test('buildReport: a panel empty on both builds is still listed as missing', () => {
  const r = buildReport({
    base: [rep({ x: 1 }, { frame_rate: 0 })],
    head: [rep({ x: 1 }, { frame_rate: 0 })],
    thresholdPct: 5,
  });
  assert.deepEqual(r.missing, ['rrm_fps_median']);
  assert.equal(r.ok, false);
});

test('buildReport refuses no repeats, a bad threshold and bad entries', () => {
  for (const bad of [
    { base: [], head: [rep({ a: 1 })], thresholdPct: 5 },
    { base: [rep({ a: 1 })], head: [rep({ a: 1 })], thresholdPct: -1 },
    { base: [null], head: [rep({ a: 1 })], thresholdPct: 5 },
    { base: [rep({ a: 1 })], head: [rep({ a: Number.NaN })], thresholdPct: 5 },
    { base: [rep({ a: 1 }, { cpu: -1 })], head: [rep({ a: 1 })], thresholdPct: 5 },
    { base: [rep({ a: 1 })], head: [rep({ a: 1 })], thresholdPct: 5, rceMinutes: Number.POSITIVE_INFINITY },
  ]) {
    assert.throws(() => buildReport(bad as never), (e) => e instanceof RunnerError && e.code === 'bad_input');
  }
});

test('reportMarkdown: verdict line, worse rows first, missing, panel counts, minutes', () => {
  const md = reportMarkdown(
    buildReport({
      base: [rep({ bsprof_cpu_us: 100, rrm_cpu_pct_median: 4, rrm_cpu_pct_peak: 5, rrm_fps_median: 60 }, { cpu: 12, frame_rate: 0 })],
      head: [rep({ bsprof_cpu_us: 150, rrm_cpu_pct_median: 4, rrm_cpu_pct_peak: 5, rrm_fps_median: 60 }, { cpu: 11, frame_rate: 0 })],
      thresholdPct: 5,
      rceMinutes: 6.25,
    }),
  );
  const lines = md.split('\n');
  assert.match(lines[0], /^\*\*FAIL\*\*: 1 worse, 1 missing \(threshold 5 %, 1 base and 1 head repeats\)$/);
  assert.ok(md.indexOf('| bsprof_cpu_us | 100 | 150 | +50.00 | worse |') < md.indexOf('| rrm_cpu_pct_peak | 5 | 5 | 0.00 | same |'));
  assert.match(md, /Missing: `rrm_fps_median`/);
  assert.match(md, /\| cpu \| 12 \| 11 \|/);
  assert.match(md, /RCE minutes used: 6\.25/);
});

test('reportMarkdown: a pass with no panels and a zero base', () => {
  const md = reportMarkdown(buildReport({ base: [rep({ a: 0 })], head: [rep({ a: 0 })], thresholdPct: 5 }));
  assert.match(md.split('\n')[0], /^\*\*PASS\*\*: 0 worse, 0 missing/);
  assert.match(md, /\| a \| 0 \| 0 \| 0\.00 \| same \|/);
  assert.doesNotMatch(md, /Panel samples|RCE minutes/);
  const inf = reportMarkdown(buildReport({ base: [rep({ a: 0 })], head: [rep({ a: 3 })], thresholdPct: 5 }));
  assert.match(inf, /\| a \| 0 \| 3 \| \+∞ \| worse \|/);
});

test('buildReport: nothing compared is a fail, and an expected metric both builds lack is missing', () => {
  const none = buildReport({ base: [rep({})], head: [rep({})], thresholdPct: 5 });
  assert.equal(none.ok, false);
  const r = buildReport({ base: [rep({ a: 1 })], head: [rep({ a: 1 })], thresholdPct: 5, expected: ['a', 'bsprof_cpu_us'] });
  assert.deepEqual(r.missing, ['bsprof_cpu_us']);
  assert.equal(r.ok, false);
});

test('buildReport: a Resource Monitor metric with no panel count is missing, never compared unchecked', () => {
  const r = buildReport({
    base: [rep({ rrm_cpu_pct_peak: 5, rrm_texture_bytes_peak: 9 }, { cpu: 3 })],
    head: [rep({ rrm_cpu_pct_peak: 5, rrm_texture_bytes_peak: 9 }, { cpu: 3 })],
    thresholdPct: 5,
  });
  assert.deepEqual(r.rows.map((x) => x.metric), ['rrm_cpu_pct_peak']);
  assert.ok(r.missing.includes('rrm_texture_bytes_peak'));
  assert.deepEqual(r.panels.graphics_memory, { base: [0], head: [0] });
  assert.equal(r.ok, false);
});

test('buildReport refuses unknown panels and names that would break the report', () => {
  for (const bad of [
    { base: [rep({ a: 1 }, { cpuu: 3 })], head: [rep({ a: 1 })], thresholdPct: 5 },
    { base: [rep(JSON.parse('{"__proto__": 1}'))], head: [rep({ a: 1 })], thresholdPct: 5 },
    { base: [rep({ 'a|b': 1 })], head: [rep({ a: 1 })], thresholdPct: 5 },
    { base: [rep({ a: 1 })], head: [rep({ a: 1 })], thresholdPct: 5, expected: ['x`y'] },
  ]) {
    assert.throws(() => buildReport(bad as never), (e) => e instanceof RunnerError && e.code === 'bad_input');
  }
});

test('reportMarkdown keeps small means readable', () => {
  const md = reportMarkdown(buildReport({ base: [rep({ m: 0.0002 })], head: [rep({ m: 0.0004 })], thresholdPct: 5 }));
  assert.match(md, /\| m \| 0\.0002 \| 0\.0004 \| \+100\.00 \| worse \|/);
});

test('buildReport: a counted panel owes all its metrics; one no repeat has is missing', () => {
  const m = { rrm_memory_used_bytes_median: 5, rrm_memory_used_bytes_peak: 6 };
  const r = buildReport({ base: [rep(m, { memory: 5 })], head: [rep(m, { memory: 5 })], thresholdPct: 5 });
  assert.deepEqual(r.missing, ['rrm_memory_anon_bytes_peak']);
  assert.equal(r.ok, false);
});

test('reportMarkdown prints huge finite values, not Infinity', () => {
  const md = reportMarkdown(buildReport({ base: [rep({ m: 1e308 })], head: [rep({ m: 1e308 })], thresholdPct: 5 }));
  assert.match(md, /\| m \| 1e\+308 \| 1e\+308 \|/);
});

// The 6 repeats of live A/A run 47381168013 (metrics and in-window panel counts).
const aa = JSON.parse(readFileSync(new URL('../../test/fixtures/aa-repeats.json', import.meta.url), 'utf8')) as {
  build: 'base' | 'head';
  metrics: Record<string, number>;
  panelCounts: Record<string, number>;
}[];
const side = (b: string) => aa.filter((r) => r.build === b).map((r) => ({ metrics: r.metrics, panelCounts: r.panelCounts }));

test('buildReport replays the live A/A: every gated metric same once texture is report-only', () => {
  const gated = buildReport({ base: side('base'), head: side('head'), thresholdPct: 5 });
  assert.deepEqual(gated.rows.filter((r) => r.verdict !== 'same').map((r) => r.metric), ['rrm_texture_bytes_peak']);
  const r = buildReport({ base: side('base'), head: side('head'), thresholdPct: 5, reportOnly: RCE_REPORT_ONLY });
  assert.equal(r.ok, true);
  assert.ok(r.rows.every((x) => x.verdict === 'same'));
  assert.deepEqual(r.reportOnly.map((x) => x.metric), ['rrm_texture_bytes_peak']);
  assert.ok(r.reportOnly[0].deltaPct < -8);
  assert.match(r.reportOnly[0].reason, /repeat/);
});

test('buildReport: a report-only metric never fails the report, but a missing one does', () => {
  const why = { m: 'drifts on this device' };
  const worse = buildReport({ base: [rep({ a: 1, m: 1 })], head: [rep({ a: 1, m: 9 })], thresholdPct: 5, reportOnly: why });
  assert.equal(worse.ok, true);
  assert.deepEqual(worse.rows.map((x) => x.metric), ['a']);
  assert.deepEqual(worse.reportOnly, [{ metric: 'm', base: 1, head: 9, deltaPct: 800, reason: 'drifts on this device' }]);
  const gone = buildReport({ base: [rep({ a: 1, m: 1 })], head: [rep({ a: 1 })], thresholdPct: 5, reportOnly: why });
  assert.equal(gone.ok, false);
  assert.deepEqual(gone.missing, ['m']);
});

test('buildReport refuses report-only entries that would break the report', () => {
  for (const reportOnly of [{ 'a|b': 'x' }, { m: '' }, { m: '   ' }, { m: 'line\nbreak' }, { m: 'pipe | here' }, { m: '<b>x</b>' }, { m: 'x'.repeat(201) }, { m: 5 }, ['m'], null]) {
    assert.throws(() => buildReport({ base: [rep({ m: 1 })], head: [rep({ m: 1 })], thresholdPct: 5, reportOnly } as never), (e) => e instanceof RunnerError && e.code === 'bad_input');
  }
});

test('reportMarkdown lists report-only metrics apart, with the reason and no verdict', () => {
  const md = reportMarkdown(buildReport({ base: [rep({ a: 1, m: 100 })], head: [rep({ a: 1, m: 50 })], thresholdPct: 5, reportOnly: { m: 'drifts on this device' } }));
  assert.match(md, /^\*\*PASS\*\*/);
  assert.match(md, /Report only, not gated:\n\n\| Metric \| Base \| Head \| Δ % \| Why \|\n\|---\|---\|---\|---\|---\|\n\| m \| 100 \| 50 \| -50\.00 \| drifts on this device \|/);
  assert.doesNotMatch(md.split('Report only')[0], /\| m \|/);
});

test('buildReport: report-only reads only checked entries; all metrics report-only fails; an empty panel is missing', () => {
  const ro = { m: 'drifts' } as Record<string, string>;
  Object.defineProperty(ro, 'a', { value: 'hidden | key', enumerable: false });
  const r = buildReport({ base: [rep({ a: 1, m: 1 })], head: [rep({ a: 9, m: 1 })], thresholdPct: 5, reportOnly: ro });
  assert.equal(r.ok, false);
  assert.equal(r.rows.find((x) => x.metric === 'a')?.verdict, 'worse');

  const all = buildReport({ base: [rep({ m: 1 })], head: [rep({ m: 1 })], thresholdPct: 5, reportOnly: { m: 'drifts' } });
  assert.equal(all.ok, false);
  assert.deepEqual(all.rows, []);

  const empty = buildReport({
    base: [rep({ rrm_texture_bytes_peak: 5, x: 1 }, { graphics_memory: 0 })],
    head: [rep({ rrm_texture_bytes_peak: 5, x: 1 }, { graphics_memory: 3 })],
    thresholdPct: 5,
    reportOnly: RCE_REPORT_ONLY,
  });
  assert.deepEqual(empty.missing, ['rrm_texture_bytes_peak']);
  assert.equal(empty.ok, false);
});

test('reportMarkdown reads a report saved before reportOnly existed', () => {
  const old = buildReport({ base: [rep({ a: 1 })], head: [rep({ a: 1 })], thresholdPct: 5 }) as Partial<ReturnType<typeof buildReport>>;
  delete old.reportOnly;
  assert.match(reportMarkdown(old as never), /^\*\*PASS\*\*/);
});
