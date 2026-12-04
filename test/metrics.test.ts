import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bsprofMetrics, rrmMetrics, rrmPanelCounts, HIGHER_IS_BETTER, RRM_PANEL_METRICS } from '../src/metrics.js';
import { compare } from '../src/stats.js';

// A real profile: the fixture channel on an RCE Cloud Device, from the M0 live smoke (run 47229345768).
const real = readFileSync(new URL('../../test/fixtures/smoke.bsprof', import.meta.url));

test('bsprofMetrics reads the totals of a complete profile', () => {
  assert.deepEqual(bsprofMetrics(real), {
    bsprof_cpu_us: 70924,
    bsprof_calls: 6,
    bsprof_alloc_bytes: 148448,
    bsprof_alloc_count: 1432,
    bsprof_retained_bytes: 110208,
  });
});

test('bsprofMetrics gives nothing for a file that is not a complete profile', () => {
  for (const buf of [Buffer.alloc(0), Buffer.from('not a profile'), Buffer.alloc(4096, 0xff), real.subarray(0, real.length - 10), real.subarray(0, 40)]) {
    assert.deepEqual(bsprofMetrics(buf), {});
  }
});

test('bsprofMetrics gives nothing for mutated bytes, and stays fast', () => {
  const m = Buffer.from(real);
  for (let i = 200; i < m.length; i += 97) m[i] = 0xff;
  const started = Date.now();
  // Corrupt records are parse errors, so the profile is not complete: no partial totals.
  assert.deepEqual(bsprofMetrics(m), {});
  assert.ok(Date.now() - started < 1_000, 'a loose bound: about 2 ms here');
});

test('bsprofMetrics on inflated numbers: huge varints give nothing, never partial totals', () => {
  // The format has no length or count fields (NUL-ended strings, tag-driven records, loops bounded by
  // the buffer), so "inflated" means huge values: 10-byte varints near 2^64 in place of real fields.
  const huge = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
  const m = Buffer.from(real);
  for (let i = 400; i + huge.length < m.length - 400; i += 300) huge.copy(m, i);
  assert.deepEqual(bsprofMetrics(m), {});
});

// A real Resource Monitor session: the fixture channel on an RCE Cloud Device, from M1 live run 2.
// The device serial and session id are replaced with placeholders.
const rrm = readFileSync(new URL('../../test/fixtures/smoke-rrm.json', import.meta.url));

test('rrmMetrics reads the median and peak of each panel', () => {
  assert.deepEqual(rrmMetrics(rrm), {
    rrm_memory_used_bytes_median: 49057792,
    rrm_memory_used_bytes_peak: 54018048,
    rrm_memory_anon_bytes_peak: 8380416,
    rrm_cpu_pct_median: 4,
    rrm_cpu_pct_peak: 4.5,
    rrm_texture_bytes_peak: 19869696,
    rrm_nodes_peak: 3,
    rrm_nodes_bytes_peak: 11944,
    rrm_fps_median: 10.154992,
    rrm_registry_bytes_peak: 32768,
    rrm_rendezvous_count_mean: 1 / 61,
    rrm_rendezvous_time_mean: 155 / 61,
    rrm_bs_objects_peak: 10,
    rrm_bs_objects_bytes_peak: 1088,
  });
});

test('rrmMetrics gives nothing for a file that is not a session', () => {
  for (const buf of [Buffer.alloc(0), Buffer.from('not json'), rrm.subarray(0, rrm.length - 10), Buffer.from('null'), Buffer.from('[]'), Buffer.from('{"session":{"live":7}}')]) {
    assert.deepEqual(rrmMetrics(buf), {});
  }
});

test('rrmMetrics skips a bad series and keeps the rest', () => {
  const j = JSON.parse(rrm.toString('utf8'));
  j.session.live.channel_cpu_usage = 'oops';
  j.session.live.channel_system_memory_usage = j.session.live.channel_system_memory_usage.map(() => ({ used: 'x', anon: null }));
  j.session.live.bs_objects = [{ groups: [{ objects_count: 'many', objects_memory: 1 }] }];
  const m = rrmMetrics(Buffer.from(JSON.stringify(j)));
  for (const k of ['rrm_cpu_pct_median', 'rrm_cpu_pct_peak', 'rrm_memory_used_bytes_median', 'rrm_memory_used_bytes_peak', 'rrm_memory_anon_bytes_peak', 'rrm_bs_objects_peak']) {
    assert.equal(Object.hasOwn(m, k), false, k);
  }
  assert.equal(m.rrm_bs_objects_bytes_peak, 1, 'only the broken field is skipped');
  assert.equal(m.rrm_nodes_peak, 3);
  assert.ok(Object.values(m).every(Number.isFinite));
});

test('rrmMetrics skips a series longer than a day of samples, and stays fast', () => {
  const j = JSON.parse(rrm.toString('utf8'));
  j.session.live.channel_cpu_usage = Array.from({ length: 86_401 }, () => ({ total: 1 }));
  const started = Date.now();
  const m = rrmMetrics(Buffer.from(JSON.stringify(j)));
  assert.equal(Object.hasOwn(m, 'rrm_cpu_pct_peak'), false);
  assert.equal(m.rrm_nodes_peak, 3);
  assert.ok(Date.now() - started < 1_000);
});

test('HIGHER_IS_BETTER names only metrics that rrmMetrics or bsprofMetrics give', () => {
  const names = new Set([...Object.keys(rrmMetrics(rrm)), ...Object.keys(bsprofMetrics(real))]);
  assert.deepEqual([...HIGHER_IS_BETTER], ['rrm_fps_median']);
  for (const k of HIGHER_IS_BETTER) assert.ok(names.has(k), k);
});

// A small session built by hand, where median, peak and mean all differ.
const session = (live: Record<string, unknown>) => Buffer.from(JSON.stringify({ session: { live } }));

test('rrmMetrics: medians leave out empty and 0 fps samples; means are per sample, peaks take the largest', () => {
  const m = rrmMetrics(session({
    graphics_rendering_frame_rate: [{ fps: null }, { fps: 0 }, { fps: null }, { fps: 30 }, { fps: 50 }, { fps: 60 }],
    channel_cpu_usage: [{ total: null }, { total: 1 }, { total: 9 }, { total: 2 }],
    sgrendezvous: [{ count: 2, total_time: 10 }, { count: 0, total_time: 0 }, { count: 3, total_time: 5 }],
  }));
  assert.deepEqual(m, { rrm_fps_median: 50, rrm_cpu_pct_median: 2, rrm_cpu_pct_peak: 9, rrm_rendezvous_count_mean: 5 / 3, rrm_rendezvous_time_mean: 5 });
});

test('rrmMetrics: a sample that is an array, or groups that are not an array, make the panel bad', () => {
  assert.deepEqual(rrmMetrics(session({ channel_cpu_usage: [{ total: 1 }, [5]] })), {});
  assert.deepEqual(rrmMetrics(session({ bs_objects: [{ groups: [] }, { groups: 'x' }] })), {});
});

test('two rrmMetrics results go through compare, with HIGHER_IS_BETTER for frame rate', () => {
  const base = { rrm_fps_median: [60, 60, 60], rrm_memory_used_bytes_peak: [100, 100, 100] };
  const head = { rrm_fps_median: [40, 40, 40], rrm_memory_used_bytes_peak: [100, 100, 100] };
  const { rows } = compare(base, head, { thresholdPct: 5, higherIsBetter: HIGHER_IS_BETTER });
  assert.deepEqual(rows.map((r) => [r.metric, r.verdict]), [['rrm_fps_median', 'worse'], ['rrm_memory_used_bytes_peak', 'same']]);
  const one = rrmMetrics(rrm);
  const samples = Object.fromEntries(Object.entries(one).map(([k, v]) => [k, [v]]));
  assert.ok(compare(samples, samples, { thresholdPct: 5, higherIsBetter: HIGHER_IS_BETTER }).rows.every((r) => r.verdict === 'same'));
});

test('rrmMetrics: a session that never rendered a frame gives a frame rate of 0, not nothing', () => {
  assert.deepEqual(rrmMetrics(session({ graphics_rendering_frame_rate: [{ fps: null }, { fps: 0 }, { fps: 0 }] })), { rrm_fps_median: 0 });
});

test('rrmMetrics drops a mean or median that overflows to Infinity', () => {
  const m = rrmMetrics(session({ sgrendezvous: [{ count: 1e308, total_time: 1 }, { count: 1e308, total_time: 2 }], channel_cpu_usage: [{ total: 1e308 }, { total: 1e308 }] }));
  assert.deepEqual(m, { rrm_rendezvous_time_mean: 1.5, rrm_cpu_pct_peak: 1e308 });
});

// The fixture session's first sample time (metadata.started_at).
const T0 = 1796388353156;

test('rrmMetrics with a window uses only the samples taken inside it', () => {
  const m = rrmMetrics(rrm, { fromMs: T0 + 47_000, toMs: T0 + 70_000 });
  assert.equal(m.rrm_memory_used_bytes_median, (49291264 + 54005760) / 2);
  assert.equal(m.rrm_memory_used_bytes_peak, 54018048);
  assert.equal(m.rrm_cpu_pct_median, (0.5 + 3.1) / 2);
  assert.equal(m.rrm_cpu_pct_peak, 4.5);
  assert.equal(m.rrm_fps_median, (10.154992 + 9.285511) / 2);
});

test('rrmMetrics with a window leaves out samples with no timestamp; bounds are inclusive', () => {
  const m = rrmMetrics(session({ channel_cpu_usage: [{ total: 9 }, { timestamp: 'x', total: 8 }, { timestamp: 100, total: 1 }, { timestamp: 200, total: 3 }, { timestamp: 201, total: 7 }] }), { fromMs: 100, toMs: 200 });
  assert.deepEqual(m, { rrm_cpu_pct_median: 2, rrm_cpu_pct_peak: 3 });
});

test('rrmPanelCounts: samples with a value per panel, in the window or in the whole session', () => {
  assert.deepEqual(rrmPanelCounts(rrm), { memory: 59, graphics_memory: 63, cpu: 59, scenegraph_nodes: 61, frame_rate: 11, registry_usage: 2, sgrendezvous: 61, object_byte_count: 61 });
  assert.deepEqual(rrmPanelCounts(rrm, { fromMs: T0, toMs: T0 + 13_000 }), { memory: 13, graphics_memory: 14, cpu: 13, scenegraph_nodes: 13, frame_rate: 1, registry_usage: 1, sgrendezvous: 13, object_byte_count: 13 });
});

test('rrmPanelCounts: a missing or broken panel counts 0, and garbage gives all zeros', () => {
  const c = rrmPanelCounts(session({ channel_cpu_usage: [{ total: 1 }, { total: 'x' }], channel_system_memory_usage: [{ used: 5 }] }));
  assert.equal(c.cpu, 0);
  assert.equal(c.memory, 1);
  assert.equal(c.frame_rate, 0);
  assert.deepEqual(Object.values(rrmPanelCounts(Buffer.from('nope'))), [0, 0, 0, 0, 0, 0, 0, 0]);
});

test('a bad window is refused', () => {
  for (const w of [{ fromMs: 5, toMs: 1 }, { fromMs: Number.NaN, toMs: 1 }, { fromMs: 0 }]) {
    assert.throws(() => rrmMetrics(rrm, w as never), /window/);
    assert.throws(() => rrmPanelCounts(rrm, w as never), /window/);
  }
});

test('RRM_PANEL_METRICS lists exactly what rrmMetrics gives, and rrmPanelCounts counts exactly those panels', () => {
  assert.deepEqual(Object.keys(rrmMetrics(rrm)).sort(), Object.values(RRM_PANEL_METRICS).flat().sort());
  assert.deepEqual(Object.keys(rrmPanelCounts(rrm)).sort(), Object.keys(RRM_PANEL_METRICS).sort());
});

test('rrmPanelCounts on a cut-short file gives all zeros; an over-long series counts 0', () => {
  assert.deepEqual(Object.values(rrmPanelCounts(rrm.subarray(0, rrm.length - 10))), [0, 0, 0, 0, 0, 0, 0, 0]);
  const c = rrmPanelCounts(session({ channel_cpu_usage: Array.from({ length: 86_401 }, () => ({ total: 1 })), channel_system_memory_usage: [{ used: 1 }] }));
  assert.equal(c.cpu, 0);
  assert.equal(c.memory, 1);
});

test('rrmPanelCounts counts the same series rrmMetrics reads first for each panel', () => {
  // memory is counted from `used`: a session with only `anon` values gives no `used` count.
  const c = rrmPanelCounts(session({ channel_system_memory_usage: [{ used: null, anon: 5 }, { used: 7, anon: 6 }] }));
  assert.equal(c.memory, 1);
});

test('rrmMetrics: an object sample with no groups is idle, not broken', () => {
  const m = rrmMetrics(session({ bs_objects: [{ timestamp: 1 }, { groups: [{ objects_count: 4, objects_memory: 40 }] }, { groups: null }] }));
  assert.deepEqual(m, { rrm_bs_objects_peak: 4, rrm_bs_objects_bytes_peak: 40 });
  assert.equal(rrmPanelCounts(session({ bs_objects: [{ timestamp: 1 }, { groups: [] }] })).object_byte_count, 1);
});
