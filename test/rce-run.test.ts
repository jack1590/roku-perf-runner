import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { runOnRce, type RunOnRceOptions } from '../src/rce-run.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TOKEN = 'tok-123-secret';

/** A fake roku-rce client that records its calls. `stopFails`: how many stops answer with a failure first. */
function fakeClient(o: { stopFails?: number; startMs?: number; startGate?: Promise<unknown> } = {}) {
  const calls: string[] = [];
  let failsLeft = o.stopFails ?? 0;
  const client = {
    findDevice: async () => ({ id: 7, name: 'perf' }),
    listSnapshots: async () => [{ id: 9, name: 'ready-snap', ready: true, firmware_version_id: null }],
    start: async () => {
      calls.push('start');
      await (o.startGate ?? sleep(o.startMs ?? 0));
      calls.push('started');
      return {};
    },
    waitUntilReady: async () => ({ running_device: { instance_api_url: 'https://instance.test' } }),
    instance: () => ({ fake: true }),
    stopStartedRuns: async () => {
      calls.push('stop');
      if (failsLeft-- > 0) return { stopped: [], ended: [], failed: [{ runId: 1, error: 'busy' }] };
      return { stopped: [{ runId: 1, deviceId: 7 }], ended: [], failed: [] };
    },
    waitUntilShutdown: async () => void calls.push('shutdown'),
  };
  return { calls, client };
}

/** A process stand-in: events, and `exit` recorded instead of ending the test. */
function fakeProc() {
  let resolve: (code: number) => void = () => {};
  const exited = new Promise<number>((r) => (resolve = r));
  const proc = Object.assign(new EventEmitter(), {
    exits: [] as number[],
    /** Resolves with the first exit code. */
    exited,
    exit: (code: number) => {
      proc.exits.push(code);
      resolve(code);
    },
  });
  return proc;
}

/** A gate a fake start waits on, opened by the test: no race with the real clock. */
function gate() {
  let open: () => void = () => {};
  const shut = new Promise<void>((r) => (open = r));
  return { shut, open };
}

/** Waits until `calls` holds `what` (polling on the event loop, not on a clock). */
async function until(calls: string[], what: string) {
  while (!calls.includes(what)) await new Promise((r) => setImmediate(r));
}

function options(over: Partial<RunOnRceOptions> = {}) {
  const lines: string[] = [];
  const { calls, client } = fakeClient();
  const proc = fakeProc();
  const opts: RunOnRceOptions = {
    token: TOKEN,
    devPassword: 'pw-456-secret',
    device: 'perf',
    snapshot: 'ready-snap',
    maxRuntimeS: 900,
    client: client as never,
    proc,
    stopRetryMs: 1,
    log: (line) => void lines.push(line),
    ...over,
  };
  return { opts, calls, proc, lines };
}

test('runOnRce hands over the instance and target, then stops the Run', async () => {
  const { opts, calls, lines } = options();
  let seen: unknown;
  const r = await runOnRce(opts, async (ctx) => {
    seen = ctx;
    return true;
  });
  assert.deepEqual(r, { passed: true, stopped: true });
  assert.deepEqual(calls, ['start', 'started', 'stop', 'shutdown']);
  assert.deepEqual((seen as { target: unknown }).target, { instanceUrl: 'https://instance.test', token: TOKEN });
  assert.ok(lines.every((l) => !l.includes(TOKEN) && !l.includes('pw-456-secret')));
});

test('runOnRce stops the Run when the body fails or throws', async () => {
  const a = options();
  assert.deepEqual(await runOnRce(a.opts, async () => false), { passed: false, stopped: true });
  assert.ok(a.calls.includes('stop'));
  const b = options();
  assert.deepEqual(await runOnRce(b.opts, async () => { throw new Error('boom'); }), { passed: false, stopped: true });
  assert.ok(b.calls.includes('stop'));
  assert.ok(b.lines.some((l) => l.includes('boom')));
});

test('runOnRce retries a failing stop 3 times, then warns that the Run may still bill', async () => {
  const { calls, client } = fakeClient({ stopFails: 5 });
  const { opts, lines } = options({ client: client as never });
  assert.deepEqual(await runOnRce(opts, async () => true), { passed: true, stopped: false });
  assert.equal(calls.filter((c) => c === 'stop').length, 3);
  assert.ok(lines.some((l) => /may still be billing/.test(l)));
});

test('runOnRce stops the Run on SIGTERM and exits 143', async () => {
  const { opts, calls, proc } = options();
  await runOnRce(opts, async () => {
    proc.emit('SIGTERM');
    await proc.exited;
    return true;
  });
  assert.deepEqual(proc.exits, [143]);
  assert.equal(calls.filter((c) => c === 'stop').length, 1);
});

test('runOnRce stops the Run on an uncaught exception, after a start in flight, and exits 1', async () => {
  const g = gate();
  const { calls, client } = fakeClient({ startGate: g.shut });
  const { opts, proc } = options({ client: client as never });
  const run = runOnRce(opts, async () => true);
  await until(calls, 'start');
  proc.emit('uncaughtException', new Error('stray'));
  g.open();
  assert.equal(await proc.exited, 1);
  await run;
  assert.deepEqual(proc.exits, [1]);
  assert.deepEqual(calls.slice(0, 3), ['start', 'started', 'stop']);
  assert.equal(calls.filter((c) => c === 'stop').length, 1);
});

test('runOnRce stops the Run on an unhandled rejection and exits 1', async () => {
  const { opts, calls, proc } = options();
  await runOnRce(opts, async () => {
    proc.emit('unhandledRejection', new Error('stray'));
    await proc.exited;
    return true;
  });
  assert.deepEqual(proc.exits, [1]);
  assert.equal(calls.filter((c) => c === 'stop').length, 1);
});

test('runOnRce removes its listeners when it returns', async () => {
  const { opts, proc } = options();
  await runOnRce(opts, async () => true);
  for (const e of ['SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection']) assert.equal(proc.listenerCount(e), 0, e);
});

test('runOnRce refuses missing settings and a snapshot that is not ready, before any start', async () => {
  for (const over of [{ token: '' }, { devPassword: '' }, { device: '' }, { snapshot: '' }, { maxRuntimeS: 0 }]) {
    const { opts, calls } = options(over);
    await assert.rejects(runOnRce(opts, async () => true));
    assert.deepEqual(calls, []);
  }
  const { opts, calls } = options({ snapshot: 'missing' });
  await assert.rejects(runOnRce(opts, async () => true), /missing or not ready/);
  assert.deepEqual(calls, []);
});

test('runOnRce fails the result on a stray error during the final stop, even when the body passed', async () => {
  const { calls, client } = fakeClient();
  const { opts, proc } = options({ client: client as never });
  const stop = client.stopStartedRuns;
  client.stopStartedRuns = async () => {
    proc.emit('unhandledRejection', new Error('stray during stop'));
    return stop();
  };
  const r = await runOnRce(opts, async () => true);
  assert.equal(r.passed, false);
  assert.equal(r.stopped, true);
  assert.equal(calls.filter((c) => c === 'stop').length, 1);
});

test('runOnRce reports stopped: false when a handler stop fails, and SIGINT exits 130', async () => {
  const { client } = fakeClient({ stopFails: 10 });
  const { opts, proc, lines } = options({ client: client as never });
  const r = await runOnRce(opts, async () => {
    proc.emit('SIGINT');
    await proc.exited;
    return true;
  });
  assert.equal(r.stopped, false);
  assert.deepEqual(proc.exits, [130]);
  assert.ok(lines.some((l) => /may still be billing/.test(l)));
});

test('runOnRce on a signal while the start is in flight waits for it, then stops', async () => {
  const g = gate();
  const { calls, client } = fakeClient({ startGate: g.shut });
  const { opts, proc } = options({ client: client as never });
  const run = runOnRce(opts, async () => true);
  await until(calls, 'start');
  proc.emit('SIGTERM');
  g.open();
  assert.equal(await proc.exited, 143);
  await run;
  assert.deepEqual(calls.slice(0, 3), ['start', 'started', 'stop']);
  assert.deepEqual(proc.exits, [143]);
});

test('runOnRce stops the Run without running the body when the device has no instance URL', async () => {
  const { calls, client } = fakeClient();
  client.waitUntilReady = async () => ({ running_device: {} }) as never;
  const { opts, lines } = options({ client: client as never });
  let ran = false;
  const r = await runOnRce(opts, async () => (ran = true));
  assert.equal(ran, false);
  assert.deepEqual(r, { passed: false, stopped: true });
  assert.ok(calls.includes('stop'));
  assert.ok(lines.some((l) => /instance_api_url/.test(l)));
});

test('runOnRce warns that a Run may bill when a signal comes and the start does not answer within the grace', async () => {
  const g = gate();
  const { calls, client } = fakeClient({ startGate: g.shut });
  const { opts, proc, lines } = options({ client: client as never, startGraceMs: 1 });
  const run = runOnRce(opts, async () => true);
  await until(calls, 'start');
  proc.emit('SIGTERM');
  // The start stays unanswered until after the handler has given up on it.
  assert.equal(await proc.exited, 143);
  assert.ok(lines.some((l) => /had not answered/.test(l)));
  g.open();
  await run;
});

test('runOnRce exits with errorExitCode after a stray error', async () => {
  const { opts, proc } = options({ errorExitCode: 2 });
  await runOnRce(opts, async () => {
    proc.emit('uncaughtException', new Error('stray'));
    await proc.exited;
    return true;
  });
  assert.deepEqual(proc.exits, [2]);
});

test('runOnRce lets a stop under way finish when a signal lands, then exits with the signal code', async () => {
  const { calls, client } = fakeClient();
  const { opts, proc, lines } = options({ client: client as never });
  const stop = client.stopStartedRuns;
  client.stopStartedRuns = async () => {
    proc.emit('SIGTERM');
    await sleep(10);
    return stop();
  };
  const r = await runOnRce(opts, async () => true);
  assert.equal(r.stopped, true);
  assert.equal(calls.filter((c) => c === 'stop').length, 1);
  assert.deepEqual(proc.exits, [143]);
  assert.ok(lines.some((l) => /SIGTERM during the stop/.test(l)));
});

test('runOnRce never runs the body once a handler began stopping during the start', async () => {
  const g = gate();
  const { calls, client } = fakeClient({ startGate: g.shut });
  const { opts, proc } = options({ client: client as never });
  let ran = false;
  const run = runOnRce(opts, async () => (ran = true));
  await until(calls, 'start');
  proc.emit('SIGTERM');
  g.open();
  await proc.exited;
  await run;
  assert.equal(ran, false);
  assert.equal(calls.filter((c) => c === 'stop').length, 1);
});

test('runOnRce exits with the signal code when a cancel lands during an error handler stop', async () => {
  const { client } = fakeClient();
  const { opts, proc } = options({ client: client as never, errorExitCode: 2 });
  const stop = client.stopStartedRuns;
  let once = false;
  client.stopStartedRuns = async () => {
    if (!once) {
      once = true;
      proc.emit('SIGTERM');
    }
    await sleep(10);
    return stop();
  };
  await runOnRce(opts, async () => {
    proc.emit('uncaughtException', new Error('stray'));
    await proc.exited;
    return true;
  });
  assert.equal(proc.exits[0], 143);
});

test('runOnRce quotes the device name in its warnings', async () => {
  const { client } = fakeClient({ stopFails: 5 });
  client.findDevice = async () => ({ id: 7, name: 'perf\n::warning::injected\u202e' });
  const { opts, lines } = options({ client: client as never });
  await runOnRce(opts, async () => true);
  assert.ok(lines.every((l) => !l.includes('\n::warning::')));
  assert.ok(lines.some((l) => l.includes('"perf\\n::warning::injected\\u202e"')));
});

test('runOnRce logs error messages on one line, so they cannot start a workflow command', async () => {
  const { opts, lines } = options();
  await runOnRce(opts, async () => {
    throw new Error('device said\n::error::injected');
  });
  assert.ok(lines.every((l) => !l.includes('\n::error::injected')));
  assert.ok(lines.some((l) => l.includes('device said\\n::error::injected')));
});

test('errorText escapes C1, line separators and bidi controls too', async () => {
  const { errorText } = await import('../src/errors.js');
  assert.equal(errorText(new Error('a\u0085b\u2028c\u202ed')), 'a\\u0085b\\u2028c\\u202ed');
  assert.equal(errorText(new Error('x\u200ey\u061cz\u200b\ufeff')), 'x\\u200ey\\u061cz\\u200b\\ufeff');
  assert.equal(errorText(new Error('s\u00adh\u{e0041}')), 's\\u00adh\\udb40\\udc41');
});

test('runOnRce on a signal bounds the shutdown wait and warns when it runs out', async () => {
  const { client } = fakeClient();
  let shutdownOpts: unknown;
  (client as { waitUntilShutdown: unknown }).waitUntilShutdown = async (_id: number, o?: { timeoutMs?: number }) => {
    shutdownOpts = o;
    throw new Error('still running after 3000 ms');
  };
  const { opts, proc, lines } = options({ client: client as never });
  await runOnRce(opts, async () => {
    proc.emit('SIGTERM');
    await proc.exited;
    return true;
  });
  assert.deepEqual(shutdownOpts, { timeoutMs: 3000 });
  assert.deepEqual(proc.exits, [143]);
  assert.ok(lines.some((l) => /may still be billing/.test(l)));
});
