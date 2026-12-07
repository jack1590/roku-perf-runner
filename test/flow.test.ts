import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RceInstance } from 'roku-rce';
import { runFlow, validateFlow, type Device, type Flow } from '../src/flow.js';

/** A fake device and clock: time moves only when the flow sleeps. */
function fake(answers: { activeApp?: () => string; mediaState?: () => string } = {}) {
  let t = 0;
  const calls: string[] = [];
  const device: Device = {
    async keypress(key) { calls.push(`key ${key}`); },
    async ecp(path, method = 'GET') {
      calls.push(`${method} ${path}`);
      if (path === 'query/active-app') return answers.activeApp?.() ?? '<active-app><app>Roku</app></active-app>';
      if (path === 'query/media-player') return answers.mediaState?.() ?? '<player error="false" state="close"/>';
      return '';
    },
  };
  const opts = { now: () => t, sleep: async (ms: number) => { t += ms; } };
  return { device, calls, opts, time: () => t };
}

test('runs steps in order: launch, keys with gaps, waits', async () => {
  const f = fake();
  const flow: Flow = { name: 'browse', steps: [{ launch: 'dev' }, { press: 'Down', times: 3, gapMs: 200 }, { wait: 1000 }, { press: 'Select' }] };
  const r = await runFlow(f.device, flow, f.opts);
  assert.equal(r.ok, true);
  assert.deepEqual(f.calls, ['POST launch/dev', 'key Down', 'key Down', 'key Down', 'key Select']);
  assert.equal(r.steps.length, 4);
  assert.equal(r.steps[1].ms, 400); // two gaps between three presses
  assert.equal(r.steps[2].ms, 1000);
  assert.equal(r.ms, 1400);
});

test('until polls ECP until the active app or the player state matches', async () => {
  let polls = 0;
  const f = fake({
    activeApp: () => (++polls < 3 ? '<active-app><app>Roku</app></active-app>' : '<active-app><app id="dev">App</app></active-app>'),
    mediaState: () => '<player state="play"/>',
  });
  const r = await runFlow(f.device, { name: 'start', steps: [{ until: { activeApp: 'dev' }, everyMs: 250 }, { until: { mediaState: 'play' } }] }, f.opts);
  assert.equal(r.ok, true);
  assert.equal(polls, 3);
  assert.equal(r.steps[0].ms, 500);
});

test('until fails with a timeout and stops the flow there', async () => {
  const f = fake();
  const r = await runFlow(f.device, { name: 'play', steps: [{ until: { mediaState: 'play' }, timeoutMs: 2000, everyMs: 500 }, { press: 'Back' }] }, f.opts);
  assert.equal(r.ok, false);
  assert.equal(r.steps.length, 1);
  assert.match(r.steps[0].error ?? '', /timeout.*mediaState play.*last: close/);
  assert.ok(!f.calls.includes('key Back'));
  assert.ok(f.time() <= 2500);
});

test('a device error fails the step with its message; probe errors keep polling until the timeout', async () => {
  const f = fake({ activeApp: () => { throw new Error('ecp_forbidden'); } });
  const r = await runFlow(f.device, { name: 'x', steps: [{ until: { activeApp: 'dev' }, timeoutMs: 1000 }] }, f.opts);
  assert.equal(r.ok, false);
  assert.match(r.steps[0].error ?? '', /ecp_forbidden/);

  const g = fake();
  g.device.keypress = async () => { throw new Error('run_ended'); };
  const r2 = await runFlow(g.device, { name: 'y', steps: [{ press: 'Home' }] }, g.opts);
  assert.equal(r2.ok, false);
  assert.match(r2.steps[0].error ?? '', /run_ended/);
});

test('validateFlow refuses bad steps before anything is sent', async () => {
  const bad: unknown[] = [
    { name: '', steps: [] },
    { name: 'x', steps: 'nope' },
    { name: 'x', steps: [{}] },
    { name: 'x', steps: [{ press: '../launch/12' }] },
    { name: 'x', steps: [{ press: 'Down', times: 0 }] },
    { name: 'x', steps: [{ press: 'Down', times: 51 }] },
    { name: 'x', steps: [{ press: 'Down', gapMs: -1 }] },
    { name: 'x', steps: [{ wait: Infinity }] },
    { name: 'x', steps: [{ until: { activeApp: 'dev' }, timeoutMs: 0 }] },
    { name: 'x', steps: [{ until: { color: 'red' } }] },
    { name: 'x', steps: [{ launch: 'dev/../x' }] },
    { name: 'x', steps: [{ press: 'Down', wait: 5 }] },
  ];
  for (const flow of bad) assert.throws(() => validateFlow(flow), { code: 'bad_flow' }, JSON.stringify(flow));
  const f = fake();
  await assert.rejects(runFlow(f.device, { name: 'x', steps: [{ press: 'Down' }, { press: '%2F' }] } as Flow, f.opts), { code: 'bad_flow' });
  assert.deepEqual(f.calls, []);
});

test('literal keys and numeric channel ids are allowed', () => {
  assert.doesNotThrow(() => validateFlow({ name: 'search', steps: [{ launch: '12345' }, { press: 'Lit_a' }, { press: 'InstantReplay' }] }));
});

// Compile-time check: a roku-rce instance can be passed as the device.
export const rceFits = (i: RceInstance): Device => i;

test('validateFlow caps delays so Node never turns a huge delay into 1 ms', () => {
  for (const step of [
    { wait: 1e15 },
    { press: 'Down', times: 2, gapMs: 600_001 },
    { until: { activeApp: 'dev' }, timeoutMs: 600_001 },
    { until: { activeApp: 'dev' }, everyMs: 99 },
    { until: { activeApp: 'dev' }, everyMs: 600_001 },
  ]) {
    assert.throws(() => validateFlow({ name: 'x', steps: [step] }), { code: 'bad_flow' }, JSON.stringify(step));
  }
  assert.doesNotThrow(() => validateFlow({ name: 'x', steps: [{ wait: 600_000 }, { until: { mediaState: 'play' }, timeoutMs: 600_000, everyMs: 100 }] }));
});

test('validateFlow refuses inherited property names as actions or probes', () => {
  for (const step of [{ constructor: 1 }, { toString: 1 }, JSON.parse('{"__proto__":1}'), { until: { constructor: 'x' } }]) {
    assert.throws(() => validateFlow({ name: 'x', steps: [step] }), { code: 'bad_flow' }, JSON.stringify(step));
  }
});

test('until fails at its timeout even when a probe never answers', async () => {
  const device: Device = { keypress: async () => {}, ecp: () => new Promise<string>(() => {}) };
  const started = Date.now();
  const r = await runFlow(device, { name: 'hang', steps: [{ until: { activeApp: 'dev' }, timeoutMs: 200 }] });
  assert.equal(r.ok, false);
  assert.match(r.steps[0].error ?? '', /timeout.*activeApp dev/);
  assert.ok(Date.now() - started < 2_000, 'the hanging probe held the step');
});

test('a key press or launch that never answers fails its step at callTimeoutMs', async () => {
  const never = () => new Promise<never>(() => {});
  for (const [device, step] of [
    [{ keypress: never, ecp: async () => '' }, { press: 'Down' }],
    [{ keypress: async () => {}, ecp: never }, { launch: 'dev' }],
  ] as [Device, Flow['steps'][number]][]) {
    const r = await runFlow(device, { name: 'hang', steps: [step] }, { callTimeoutMs: 100 });
    assert.equal(r.ok, false);
    assert.match(r.steps[0].error ?? '', /no answer from the device in 100 ms/);
  }
});

test('runFlow refuses a bad callTimeoutMs', async () => {
  const f = fake();
  for (const callTimeoutMs of [0, -1, NaN, 600_001]) {
    await assert.rejects(runFlow(f.device, { name: 'x', steps: [{ wait: 0 }] }, { ...f.opts, callTimeoutMs }), { code: 'bad_input' });
  }
});

test('the last probe before the deadline still gets time to answer', async () => {
  let t = 0;
  const device: Device = {
    keypress: async () => {},
    // Answers after 50 ms of real time, once the fake clock reaches 990 ms (10 ms before the deadline).
    ecp: () => new Promise((r) => setTimeout(() => r(t >= 990 ? '<app id="dev">X</app>' : '<app>Roku</app>'), 50)),
  };
  const r = await runFlow(device, { name: 'x', steps: [{ until: { activeApp: 'dev' }, timeoutMs: 1000, everyMs: 990 }] }, { now: () => t, sleep: async (ms) => { t += ms; } });
  assert.equal(r.ok, true, r.steps[0].error);
});

test('validateFlow caps the number of steps', () => {
  const steps = (n: number) => Array.from({ length: n }, () => ({ wait: 0 }));
  assert.doesNotThrow(() => validateFlow({ name: 'x', steps: steps(200) }));
  assert.throws(() => validateFlow({ name: 'x', steps: steps(201) }), { code: 'bad_flow' });
});

test('validateFlow refuses a flow with no steps', () => {
  assert.throws(() => validateFlow({ name: 'x', steps: [] }), { code: 'bad_flow' });
});

const playing = (position: number, duration = 3_450_299) => `<player state="play" error="false"><position>${position} ms</position><duration>${duration} ms</duration><is_live blocked="false">false</is_live></player>`;
const closed = '<player state="close" error="false"/>';
/** Media-player answers in order; the last one repeats. */
const script = (...xs: (string | Error)[]) => () => {
  const x = xs.length > 1 ? (xs.shift() as string | Error) : xs[0];
  if (x instanceof Error) throw x;
  return x;
};
const LINK = { contentId: 'series=series:a:1|episode=3', mediaType: 'episode' };

test('play sends the deep link, waits until content moves, and records the start time', async () => {
  const f = fake({ mediaState: script(closed, closed, '<player state="buffer"/>', playing(500), playing(500), playing(750)) });
  const r = await runFlow(f.device, { name: 'vod', steps: [{ wait: 1000 }, { play: LINK, metric: 'vod_start_ms' }] }, f.opts);
  assert.equal(r.ok, true, r.steps.at(-1)?.error);
  assert.deepEqual(f.calls.slice(0, 2), ['GET query/media-player', 'POST input?contentId=series%3Dseries%3Aa%3A1%7Cepisode%3D3&mediaType=episode']);
  // Five polls after the link, 250 ms apart. The stuck position (500, 500) does not count.
  assert.deepEqual(r.metrics, { vod_start_ms: 1000 });
});

test('play does not take a splash video for content, and fails with the last state', async () => {
  let pos = 0;
  const f = fake({ mediaState: () => playing((pos += 100), 3029) });
  const r = await runFlow(f.device, { name: 'vod', steps: [{ play: LINK, metric: 'vod_start_ms', timeoutMs: 2000 }, { press: 'Back' }] }, f.opts);
  assert.equal(r.ok, false);
  assert.match(r.steps[0].error ?? '', /timeout after 2000 ms waiting for content to play \(last: play, no content\)/);
  assert.deepEqual(r.metrics, {});
  assert.ok(!f.calls.includes('key Back'));
});

test('play waits for earlier content to stop, and never sends the link over it', async () => {
  const stops = fake({ mediaState: script(playing(60_000), '<player state="buffer"/>', closed, playing(10), playing(20)) });
  const r = await runFlow(stops.device, { name: 'vod', steps: [{ play: LINK, metric: 'vod_start_ms' }] }, stops.opts);
  assert.deepEqual(r.metrics, { vod_start_ms: 250 }); // from the link, not from the wait before it
  assert.equal(stops.calls.findIndex((c) => c.startsWith('POST')), 3);

  const paused = playing(60_000).replace('"play"', '"pause"');
  for (const x of [playing(60_000), paused, '<player state="buffer"/>', '', '<html>502</html>']) {
    const f = fake({ mediaState: () => x });
    const bad = await runFlow(f.device, { name: 'vod', steps: [{ play: LINK }] }, f.opts);
    assert.match(bad.steps[0].error ?? '', /timeout after 10000 ms waiting for earlier playback to stop/, x);
    assert.ok(!f.calls.some((c) => c.startsWith('POST')), x);
  }
});

test('play: the whole step keeps to its timeout', async () => {
  const f = fake({ mediaState: script(...Array(20).fill(new Error('502')), closed) });
  const r = await runFlow(f.device, { name: 'vod', steps: [{ play: LINK, timeoutMs: 20_000 }] }, f.opts);
  assert.match(r.steps[0].error ?? '', /timeout after 20000 ms waiting for content to play/);
  assert.equal(f.time(), 20_000);
});

test('play: the start time includes sending the link', async () => {
  const f = fake({ mediaState: script(closed, playing(10), playing(20)) });
  const { ecp } = f.device;
  f.device.ecp = async (p, m) => { if (m === 'POST') await f.opts.sleep(400); return ecp(p, m); };
  const r = await runFlow(f.device, { name: 'vod', steps: [{ play: LINK, metric: 'vod_start_ms' }] }, f.opts);
  assert.deepEqual(r.metrics, { vod_start_ms: 650 });
});

test('play: a poll that never answers ends at the timeout', async () => {
  const f = fake({ mediaState: () => closed });
  const { ecp } = f.device;
  let sent = false;
  f.device.ecp = (p, m) => { if (m === 'POST') sent = true; return sent && m !== 'POST' ? new Promise(() => {}) : ecp(p, m); };
  const r = await runFlow(f.device, { name: 'vod', steps: [{ play: LINK, timeoutMs: 50 }] });
  assert.match(r.steps[0].error ?? '', /timeout after 50 ms waiting for content to play/);
});

test('play: minDurationMs keeps an ad from counting', async () => {
  let pos = 0;
  const f = fake({ mediaState: () => (f.calls.some((c) => c.startsWith('POST')) ? playing((pos += 100), 30_000) : closed) });
  const r = await runFlow(f.device, { name: 'vod', steps: [{ play: LINK, minDurationMs: 600_000, timeoutMs: 2000 }] }, f.opts);
  assert.match(r.steps[0].error ?? '', /last: play, no content/);
});

test('play: minDurationMs also decides what must stop first', async () => {
  const steps = (minDurationMs: number) => [{ play: LINK, minDurationMs, timeoutMs: 2000 }];
  const clip = fake({ mediaState: () => playing(1000, 5000) });
  const r = await runFlow(clip.device, { name: 'x', steps: steps(3000) }, clip.opts);
  assert.match(r.steps[0].error ?? '', /waiting for earlier playback to stop/);
  const preview = fake({ mediaState: script(playing(1000, 30_000), playing(10), playing(20)) });
  assert.equal((await runFlow(preview.device, { name: 'x', steps: steps(600_000) }, preview.opts)).ok, true);
});

test('a signal stops a step that polls, with what it last saw, and no later step runs', async () => {
  for (const step of [{ play: LINK }, { until: { mediaState: 'play' } }] as const) {
    const stop = new AbortController();
    let polls = 0;
    const f = fake({ mediaState: () => { if (++polls === 4) stop.abort(); return closed; } });
    const r = await runFlow(f.device, { name: 'x', steps: [step, { press: 'Back' }] }, { ...f.opts, signal: stop.signal });
    assert.match(r.steps[0].error ?? '', /^stopped while waiting for .*last: close/);
    assert.equal(polls, 4);
    assert.ok(!f.calls.includes('key Back'));
  }
});

test('play retries a failed poll, before and after the link', async () => {
  const f = fake({ mediaState: script(new Error('502'), closed, new Error('502'), playing(10), new Error('502'), playing(20)) });
  const r = await runFlow(f.device, { name: 'vod', steps: [{ play: LINK, metric: 'vod_start_ms' }] }, f.opts);
  assert.equal(r.ok, true, r.steps[0].error);
  assert.deepEqual(r.metrics, { vod_start_ms: 750 });
});

test('play: a position from before a stall does not count as movement', async () => {
  const f = fake({ mediaState: script(closed, playing(10), '<player state="buffer"/>', playing(20), playing(30)) });
  const r = await runFlow(f.device, { name: 'vod', steps: [{ play: LINK, metric: 'vod_start_ms' }] }, f.opts);
  assert.deepEqual(r.metrics, { vod_start_ms: 750 });
});

test('a stopped poll that never answers leaves no timer behind', async () => {
  const timers = () => process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
  const stop = new AbortController();
  const f = fake();
  f.device.ecp = () => new Promise(() => {});
  const before = timers();
  const run = runFlow(f.device, { name: 'x', steps: [{ play: LINK }] }, { ...f.opts, signal: stop.signal });
  assert.equal(timers(), before + 1);
  stop.abort();
  assert.match((await run).steps[0].error ?? '', /^stopped while waiting for earlier playback to stop/);
  assert.equal(timers(), before);
});

test('a poll stopped during its pause leaves no timer behind', async () => {
  const timers = () => process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
  const stop = new AbortController();
  const f = fake();
  const before = timers();
  const run = runFlow(f.device, { name: 'x', steps: [{ until: { mediaState: 'play' }, timeoutMs: 60_000, everyMs: 60_000 }] }, { signal: stop.signal });
  await new Promise((r) => setImmediate(r));
  assert.equal(timers(), before + 1);
  stop.abort();
  assert.match((await run).steps[0].error ?? '', /^stopped while waiting for mediaState play \(last: close\)/);
  assert.equal(timers(), before);
});

test('open sends a deep link to the running channel and waits for nothing', async () => {
  const f = fake({ mediaState: () => playing(60_000) });
  const r = await runFlow(f.device, { name: 'x', steps: [{ open: LINK }, { press: 'Down' }] }, f.opts);
  assert.equal(r.ok, true);
  assert.deepEqual(f.calls, ['POST input?contentId=series%3Dseries%3Aa%3A1%7Cepisode%3D3&mediaType=episode', 'key Down']);
  assert.deepEqual(r.metrics, {});
  for (const s of [{ open: 'x' }, { open: { contentId: 'a' } }, { open: { ...LINK, extra: 1 } }, { open: LINK, metric: 'a_ms' }, { open: LINK, timeoutMs: 5 }, { open: LINK, play: LINK }]) {
    assert.throws(() => validateFlow({ name: 'x', steps: [s] }), { code: 'bad_flow' }, JSON.stringify(s));
  }
});

test('validateFlow refuses bad play steps', () => {
  const bad: unknown[] = [
    { play: 'x' }, { play: {} }, { play: { contentId: 'a' } }, { play: { contentId: '', mediaType: 'movie' } },
    { play: { contentId: 'a'.repeat(513), mediaType: 'movie' } }, { play: { contentId: 'a\nb', mediaType: 'movie' } }, { play: { contentId: 'a', mediaType: 'mo/vie' } },
    { play: { ...LINK, extra: 'x' } }, { play: LINK, timeoutMs: 0 }, { play: LINK, minDurationMs: -1 }, { play: LINK, minDurationMs: 600_001 }, { play: LINK, everyMs: 10 }, { play: LINK, times: 2 },
    { play: LINK, metric: 'start' }, { play: LINK, metric: 'rrm_x_ms' }, { play: LINK, metric: 'bsprof_x_ms' }, { play: LINK, metric: 'a|b_ms' },
  ];
  for (const s of bad) assert.throws(() => validateFlow({ name: 'x', steps: [s] }), { code: 'bad_flow' }, JSON.stringify(s));
  assert.throws(() => validateFlow({ name: 'x', steps: [{ play: LINK, metric: 'a_ms' }, { play: LINK, metric: 'a_ms' }] }), { code: 'bad_flow' });
  validateFlow({ name: 'x', steps: [{ play: LINK, metric: 'vod_start_ms' }, { play: LINK, metric: 'live_start_ms' }] });
});
