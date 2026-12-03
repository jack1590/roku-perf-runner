import { test } from 'node:test';
import assert from 'node:assert/strict';
import { median, compare } from '../src/stats.js';

test('median of odd and even counts, unsorted input left alone', () => {
  const xs = [5, 1, 3];
  assert.equal(median(xs), 3);
  assert.deepEqual(xs, [5, 1, 3]);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([7]), 7);
});

test('median refuses empty or non-finite input', () => {
  assert.throws(() => median([]), { code: 'bad_input' });
  assert.throws(() => median([1, NaN]), { code: 'bad_input' });
  assert.throws(() => median([1, Infinity]), { code: 'bad_input' });
});

test('compare gives a verdict per metric against the threshold', () => {
  const base = { launch_ms: [1000, 1100, 1050], memory_mb: [200, 210, 205], fps: [58, 60, 59] };
  const head = { launch_ms: [1300, 1250, 1280], memory_mb: [204, 206, 205], fps: [50, 51, 52] };
  const { rows, missing } = compare(base, head, { thresholdPct: 5, higherIsBetter: ['fps'] });
  assert.deepEqual(missing, []);
  const by = Object.fromEntries(rows.map((r) => [r.metric, r]));
  assert.equal(by.launch_ms.verdict, 'worse');
  assert.equal(by.launch_ms.base, 1050);
  assert.equal(by.launch_ms.head, 1280);
  assert.equal(Math.round(by.launch_ms.deltaPct * 10) / 10, 21.9);
  assert.equal(by.memory_mb.verdict, 'same');
  assert.equal(by.fps.verdict, 'worse'); // fewer frames is worse
  assert.deepEqual(rows.map((r) => r.metric), ['fps', 'launch_ms', 'memory_mb']);
});

test('compare: lower is better by default, boundary is same, zero base, one-sided metrics', () => {
  const { rows, missing } = compare(
    { a: [100], b: [100], z: [0], onlyBase: [1] },
    { a: [90], b: [105], z: [3], onlyHead: [1] },
    { thresholdPct: 5 },
  );
  const by = Object.fromEntries(rows.map((r) => [r.metric, r]));
  assert.equal(by.a.verdict, 'better');
  assert.equal(by.b.verdict, 'same'); // exactly 5 % is within the threshold
  assert.equal(by.z.deltaPct, Infinity);
  assert.equal(by.z.verdict, 'worse');
  assert.deepEqual(missing, ['onlyBase', 'onlyHead']);
});

test('compare validates the threshold', () => {
  assert.throws(() => compare({}, {}, { thresholdPct: -1 }), { code: 'bad_input' });
  assert.throws(() => compare({}, {}, { thresholdPct: NaN }), { code: 'bad_input' });
});

test('compare ignores inherited names and keeps decimal thresholds exact', () => {
  const { rows, missing } = compare({ a: [1.2], b: [0.7] }, { a: [1.26], b: [0.735], constructor: [1] }, { thresholdPct: 5 });
  assert.deepEqual(missing, ['constructor']);
  assert.deepEqual(rows.map((r) => r.verdict), ['same', 'same']); // both exactly +5 %
});

test('bad samples give bad_input naming the metric and the side', () => {
  for (const xs of [null, 5, 'x', {}]) assert.throws(() => median(xs as unknown as number[]), { code: 'bad_input' });
  assert.throws(() => compare({ fps: [60] }, { fps: [] }, { thresholdPct: 5 }), { code: 'bad_input', message: /fps.*head/ });
  assert.throws(() => compare({ fps: null as unknown as number[] }, { fps: [1] }, { thresholdPct: 5 }), { code: 'bad_input', message: /fps.*base/ });
});

test('compare refuses sample maps that are not objects', () => {
  for (const bad of [null, undefined, 5, 'x', [[1]]]) {
    assert.throws(() => compare(bad as unknown as Record<string, number[]>, {}, { thresholdPct: 5 }), { code: 'bad_input' });
    assert.throws(() => compare({}, bad as unknown as Record<string, number[]>, { thresholdPct: 5 }), { code: 'bad_input' });
  }
});
