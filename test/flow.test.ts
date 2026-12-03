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
