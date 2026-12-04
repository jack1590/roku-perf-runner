import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bsprofMetrics } from '../src/metrics.js';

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
