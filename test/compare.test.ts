import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { channelVariants, compareBuilds, typicalTryMs, warmUpAllowanceMs, type CompareBuildsOptions } from '../src/compare.js';
import { rrmMetrics, rrmPanelCounts } from '../src/metrics.js';
import { RunnerError } from '../src/errors.js';

function hasZipCli() {
  try {
    execFileSync('zip', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const fixture = (f: string) => new URL(`../../test/fixtures/${f}`, import.meta.url);
const BSPROF = fixture('smoke.bsprof');
const RRM = fixture('smoke-rrm.json');
// The fixture session's first sample time, and a time after its last sample.
const T0 = 1796388353156;
const T_END = T0 + 70_000;

const zipOf = (manifest: string) =>
  Buffer.from(zipSync({ manifest: strToU8(manifest), 'source/main.brs': strToU8('sub main()\nend sub\n') }));
const manifestOf = (zip: Buffer) => strFromU8(unzipSync(new Uint8Array(zip)).manifest);
const CHANNEL = zipOf('title=fixture\nmajor_version=1\n');

/** A device whose scene is up after `sceneAfter` root polls. Records installs and ECP posts. */
function fakeDevice(sceneAfter = 0) {
  const calls: string[] = [];
  let polls = 0;
  return {
    calls,
    device: {
      keypress: async (k: string) => void calls.push(`key ${k}`),
      ecp: async (p: string, method?: 'GET' | 'POST') => {
        if (method === 'POST') {
          calls.push(`post ${p}`);
          return '';
        }
        if (p === 'query/active-app') return '<active-app><app id="dev" type="appl">F</app></active-app>';
        if (p === 'query/sgnodes/roots') return `<sgnodes><Root_Nodes node-count="${polls++ >= sceneAfter ? 2 : 0}"></Root_Nodes></sgnodes>`;
        return '';
      },
      install: async (zip: Buffer) => void calls.push(`install ${manifestOf(zip).includes('bsprof_enable=1') ? 'profile' : 'plain'}`),
      deleteDevChannel: async () => void calls.push('delete'),
    },
  };
}

/** Options with fake captures that copy the real fixtures; the head build's CPU samples are doubled. */
function options(over: Partial<CompareBuildsOptions> = {}) {
  const outDir = mkdtempSync(path.join(tmpdir(), 'rpr-cmp-'));
  const { device, calls } = fakeDevice();
  let t = T0 - 5_000;
  const opts: CompareBuildsOptions = {
    device,
    target: { host: '127.0.0.1', devPassword: 'x' } as never,
    base: CHANNEL,
    head: CHANNEL,
    flow: { name: 'browse', steps: [{ press: 'Down' }] },
    outDir,
    repeats: 2,
    warmUpMs: 0, // tested on its own below
    now: () => t,
    capture: {
      bsprof: async (o) => {
        // Ends after the one-press flow on a real clock too, so a profile is never cut short by chance.
        await new Promise((r) => setTimeout(r, 30));
        copyFileSync(BSPROF, o.out);
        return { path: o.out, bytes: 1, endedBy: 'device', homeStatus: 200 } as never;
      },
      rrm: async (o) => {
        t = T0 - 5_000; // each capture starts before the session's first sample
        await new Promise((r) => setTimeout(r, 20));
        const j = JSON.parse(readFileSync(RRM, 'utf8'));
        if (o.outFile.includes('head')) for (const s of j.session.live.channel_cpu_usage) s.total *= 2;
        writeFileSync(o.outFile, JSON.stringify(j));
        t = T_END;
        return { path: o.outFile, bytes: 1, flushed: true } as never;
      },
    },
    ...over,
  };
  return { opts, calls };
}

test('channelVariants: one manifest with the profiler keys, one with none; other files unchanged', () => {
  const v = channelVariants(zipOf('title=x\nbsprof_enable=0\nbsprof_sample_ratio=0.5\n'));
  const prof = manifestOf(v.profile);
  assert.equal(prof.match(/^bsprof_enable=1$/gm)?.length, 1);
  assert.match(prof, /^bsprof_data_dest=network$/m);
  assert.doesNotMatch(manifestOf(v.plain), /bsprof_/);
  assert.match(manifestOf(v.plain), /^title=x$/m);
  assert.equal(strFromU8(unzipSync(new Uint8Array(v.plain))['source/main.brs']), 'sub main()\nend sub\n');
});

test('channelVariants: the profile install exits on Home (no Instant Resume) and skips line data; the plain one keeps both as they are', () => {
  const v = channelVariants(zipOf('title=x\r\nsdk_instant_resume=1\r\n sdk_instant_resume = 1\r\n# sdk_instant_resume notes\r\n'));
  assert.doesNotMatch(manifestOf(v.profile), /^\s*sdk_instant_resume/m);
  assert.match(manifestOf(v.profile), /^# sdk_instant_resume notes$/m);
  assert.match(manifestOf(v.profile), /^bsprof_enable_lines=0$/m);
  assert.match(manifestOf(v.profile), /^bsprof_enable_mem=1$/m);
  assert.match(manifestOf(v.plain), /^sdk_instant_resume=1$/m);
});

test('channelVariants refuses a zip without a root manifest, and garbage', () => {
  const noManifest = Buffer.from(zipSync({ 'source/main.brs': strToU8('x') }));
  for (const z of [noManifest, Buffer.from('not a zip')]) {
    assert.throws(() => channelVariants(z), (e) => e instanceof RunnerError && e.code === 'bad_input');
  }
});

test('compareBuilds: ABBA order, profile then Resource Monitor per build, and an A/A report that passes', async () => {
  const { opts, calls } = options({ head: CHANNEL, flow: { name: 'browse', steps: [{ press: 'Down' }] } });
  // Same captures on both sides: undo the head CPU doubling for an A/A.
  const rrm = opts.capture!.rrm!;
  opts.capture!.rrm = (o) => rrm({ ...o, outFile: o.outFile.replace('head', 'hd') }).then((r) => {
    copyFileSync(r.path, o.outFile);
    return { ...r, path: o.outFile };
  });
  const { report, repeats } = await compareBuilds(opts);
  assert.deepEqual(repeats.map((r) => `${r.build}${r.repeat}`), ['base1', 'head1', 'head2', 'base2']);
  assert.deepEqual(calls.filter((c) => c.startsWith('install')), Array(4).fill(['install profile', 'install plain']).flat());
  assert.equal(report.ok, true, JSON.stringify(report.missing));
  assert.ok(report.rows.length >= 18 && report.reportOnly.length === 1);
  assert.ok(report.rows.every((r) => r.verdict === 'same'));
  assert.equal(calls.filter((c) => c === 'post launch/dev').length, 8);
});

test('compareBuilds: the window runs from the first loop to the end of the capture', async () => {
  const { opts } = options({ repeats: 1 });
  const { repeats } = await compareBuilds(opts);
  const r = repeats.find((x) => x.build === 'base')!;
  assert.deepEqual(r.window, { fromMs: T0 - 5_000, toMs: T_END });
  const session = readFileSync(r.rrmPath);
  assert.deepEqual(r.panelCounts, rrmPanelCounts(session, r.window));
  assert.equal(r.metrics.rrm_cpu_pct_peak, rrmMetrics(session, r.window).rrm_cpu_pct_peak);
  assert.equal(r.metrics.bsprof_cpu_us, 70924);
});

test('compareBuilds: a head build that uses more CPU is worse', async () => {
  const { opts } = options();
  const { report } = await compareBuilds(opts);
  assert.equal(report.ok, false);
  const verdict = (m: string) => report.rows.find((r) => r.metric === m)?.verdict;
  assert.equal(verdict('rrm_cpu_pct_peak'), 'worse');
  assert.equal(verdict('bsprof_cpu_us'), 'same');
});

test('compareBuilds: a broken profile and a capture outside the window fail closed', async () => {
  const { opts } = options({ repeats: 1 });
  opts.capture!.bsprof = async (o) => {
    await new Promise((r) => setTimeout(r, 30)); // a capture outlasts the one-press flow
    writeFileSync(o.out, 'garbage');
    return { path: o.out, bytes: 7, endedBy: 'device', homeStatus: 200 } as never;
  };
  opts.now = () => 1; // every window ends before the session's samples
  const { report } = await compareBuilds(opts);
  assert.equal(report.ok, false);
  assert.ok(report.missing.includes('bsprof_cpu_us'));
  assert.ok(report.missing.includes('rrm_memory_used_bytes_peak'));
});

test('compareBuilds: a scene that never comes up throws scene_timeout', async () => {
  const { opts } = options({ repeats: 1, sceneTimeoutMs: 200, now: Date.now });
  opts.device = fakeDevice(1_000_000).device;
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'scene_timeout');
});

test('compareBuilds: a failing flow throws flow_failed', async () => {
  const { opts } = options({ repeats: 1 });
  opts.device = { ...opts.device, keypress: async () => { throw new Error('device gone'); } };
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'flow_failed' && /device gone/.test(e.message));
});

test('compareBuilds refuses bad options before touching the device', async () => {
  for (const over of [
    { repeats: 0 }, { repeats: 11 }, { repeats: 1.5 }, { flow: { name: '', steps: [] } }, { thresholdPct: -1 }, { channelId: 'bad id' },
    { profileSeconds: -1 }, { profileSeconds: 601 }, { installRetryMs: -1 }, { installRetryMs: 60_001 }, { rrmSeconds: 1.5 }, { sceneTimeoutMs: 0 }, { deadlineMs: Number.NaN },
    { reportOnly: { m: 'a | b' } }, { reportOnly: null }, { warmUpMs: -1 }, { warmUpMs: 600_001 },
  ]) {
    const { opts, calls } = options(over as never);
    await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError);
    assert.deepEqual(calls, []);
  }
});

test('channelVariants handles CRLF and a BOM, and refuses an oversized zip or one that unzips too big', () => {
  const v = channelVariants(zipOf('﻿title=x\r\nbsprof_enable=0\r\nmajor_version=1\r\n'));
  assert.doesNotMatch(manifestOf(v.plain), /bsprof_/);
  assert.match(manifestOf(v.plain), /^major_version=1$/m);
  assert.equal(manifestOf(v.profile).match(/^bsprof_enable=1$/gm)?.length, 1);
  const small = { zipBytes: 4096, unzippedBytes: 1000 };
  assert.throws(() => channelVariants(Buffer.alloc(4097), small), (e) => e instanceof RunnerError && /at most/.test(e.message));
  const bomb = Buffer.from(zipSync({ manifest: strToU8('title=x\n'), 'big.bin': new Uint8Array(1001) }));
  assert.throws(() => channelVariants(bomb, small), (e) => e instanceof RunnerError && /unzips to more/.test(e.message));
});

/** A device whose scene shows `polls[n]` root polls after launch n (the last entry repeats). */
function lateSceneDevice(polls: number[]) {
  const base = fakeDevice(0).device;
  let launches = 0;
  let since = 0;
  return {
    ...base,
    ecp: async (p: string, m?: 'GET' | 'POST') => {
      if (m === 'POST' && p === 'launch/dev') {
        launches++;
        since = 0;
      }
      if (p === 'query/sgnodes/roots') {
        const need = polls[Math.min(launches, polls.length) - 1] ?? 0;
        return `<sgnodes><Root_Nodes node-count="${since++ >= need ? 2 : 0}"></Root_Nodes></sgnodes>`;
      }
      return base.ecp(p, m);
    },
  };
}

/** A profile capture that runs its whole length (on a 1 s profile), as a real one does. */
const fullCapture = (real: NonNullable<CompareBuildsOptions['capture']>['bsprof']) => async (o: Parameters<NonNullable<typeof real>>[0]) => {
  await new Promise((r) => setTimeout(r, (o.seconds ?? 1) * 1000));
  return real!(o);
};

test('compareBuilds: a scene too late for the profile throws profile_too_short (after one more try)', async () => {
  // The scene shows about 1 s after each launch; the 1 s profile ends before the 0.3 s flow does.
  const { opts } = options({ repeats: 1, now: Date.now, profileSeconds: 1, flow: { name: 'slow', steps: [{ wait: 300 }] } });
  opts.device = lateSceneDevice([4]);
  opts.capture!.bsprof = fullCapture(opts.capture!.bsprof);
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'profile_too_short');
});

test('compareBuilds retries a profile that answers HTTP 503', async () => {
  const { opts } = options({ repeats: 1 });
  const real = opts.capture!.bsprof!;
  let calls = 0;
  opts.capture!.bsprof = async (o) => {
    if (++calls <= 2) throw new Error('profiler stream answered HTTP 503');
    return real(o);
  };
  const { repeats } = await compareBuilds(opts);
  assert.equal(calls, 4); // base: two 503s and a success; head: one success
  assert.equal(repeats.length, 2);
});

test('compareBuilds waits for a running capture before it throws', async () => {
  // Profile phase: the flow fails while the profile still streams.
  const a = options({ repeats: 1 });
  let profileDone = false;
  a.opts.capture!.bsprof = async (o) => {
    await new Promise((r) => setTimeout(r, 50));
    profileDone = true;
    copyFileSync(BSPROF, o.out);
    return { path: o.out, bytes: 1, endedBy: 'device', homeStatus: 200 } as never;
  };
  a.opts.device = { ...a.opts.device, keypress: async () => { throw new Error('gone'); } };
  await assert.rejects(compareBuilds(a.opts), (e) => e instanceof RunnerError && e.code === 'flow_failed');
  assert.equal(profileDone, true);

  // Resource Monitor phase: the flow fails inside the loop.
  const b = options({ repeats: 1 });
  let presses = 0;
  let sessionDone = false;
  const rrm = b.opts.capture!.rrm!;
  b.opts.capture!.rrm = (o) => rrm(o).finally(() => (sessionDone = true));
  b.opts.device = { ...b.opts.device, keypress: async () => { if (++presses > 1) throw new Error('gone'); } };
  await assert.rejects(compareBuilds(b.opts), (e) => e instanceof RunnerError && e.code === 'flow_failed');
  assert.equal(sessionDone, true);
});

test('compareBuilds: an unflushed session gives no Resource Monitor metrics, so the report fails', async () => {
  const { opts } = options({ repeats: 1 });
  const rrm = opts.capture!.rrm!;
  opts.capture!.rrm = (o) => rrm(o).then((r) => ({ ...r, flushed: false }));
  const { report, repeats } = await compareBuilds(opts);
  assert.equal(report.ok, false);
  assert.ok(report.missing.includes('rrm_cpu_pct_peak'));
  assert.ok(repeats.every((r) => Object.values(r.panelCounts).every((n) => n === 0) && r.rrmFlushed === false));
});

test('compareBuilds hands over each repeat as it ends, and stops before a deadline', async () => {
  const seen: string[] = [];
  const { opts } = options({ onRepeat: (r) => seen.push(`${r.build}${r.repeat}`) });
  await compareBuilds(opts);
  assert.deepEqual(seen, ['base1', 'head1', 'head2', 'base2']);

  const late = options({ now: Date.now, deadlineMs: Date.now() - 1, onRepeat: () => assert.fail('nothing should run') });
  await assert.rejects(compareBuilds(late.opts), (e) => e instanceof RunnerError && e.code === 'out_of_time');
});

test('compareBuilds: captures that wrote no file fail the report closed', async () => {
  const { opts } = options({ repeats: 1 });
  opts.capture!.bsprof = async (o) => {
    await new Promise((r) => setTimeout(r, 30)); // a capture outlasts the one-press flow
    return { path: o.out, bytes: 0, endedBy: 'device', homeStatus: 200 } as never;
  };
  const rrm = opts.capture!.rrm!;
  opts.capture!.rrm = (o) => rrm(o).then((r) => ({ ...r, path: `${o.outFile}.never-written` }));
  const { report } = await compareBuilds(opts);
  assert.equal(report.ok, false);
  assert.ok(report.missing.includes('bsprof_cpu_us') && report.missing.includes('rrm_cpu_pct_peak'));
});

test('compareBuilds deletes the old channel before every install', async () => {
  const { opts, calls } = options({ repeats: 1 });
  await compareBuilds(opts);
  const seq = calls.filter((c) => c === 'delete' || c.startsWith('install'));
  const oneBuild = ['delete', 'install profile', 'delete', 'install plain'];
  assert.deepEqual(seq, [...oneBuild, ...oneBuild]);
});

test('compareBuilds stops before a build and repeat that the longest one so far says would overrun', async () => {
  const seen: string[] = [];
  const { opts, calls } = options({ now: Date.now, onRepeat: (r) => seen.push(`${r.build}${r.repeat}`) });
  const rrm = opts.capture!.rrm!;
  opts.capture!.rrm = async (o) => {
    await new Promise((r) => setTimeout(r, 1200));
    return rrm(o);
  };
  // The first starts in time even on a slow machine; it takes over 1.2 s, so the second can't fit.
  opts.deadlineMs = Date.now() + 1000;
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'out_of_time');
  assert.deepEqual(seen, ['base1']);
  assert.equal(calls.filter((c) => c.startsWith('install')).length, 2);
});

test('compareBuilds treats an oversized capture file as no capture', async () => {
  const { opts } = options({ repeats: 1 });
  opts.capture!.bsprof = async (o) => {
    await new Promise((r) => setTimeout(r, 30)); // a capture outlasts the one-press flow
    writeFileSync(o.out, '');
    truncateSync(o.out, 64 * 1024 * 1024 + 1); // sparse: no memory or disk used
    return { path: o.out, bytes: 1, endedBy: 'device', homeStatus: 200 } as never;
  };
  const { report } = await compareBuilds(opts);
  assert.ok(report.missing.includes('bsprof_cpu_us'));
});

test('compareBuilds installs and tries once more when the scene never comes up, then gives up', async () => {
  // The scene shows only from the second launch on.
  const once = options({ repeats: 1, sceneTimeoutMs: 300 });
  let launches = 0;
  const ecp = once.opts.device.ecp;
  once.opts.device = {
    ...once.opts.device,
    ecp: async (p: string, method?: 'GET' | 'POST') => {
      if (method === 'POST' && p === 'launch/dev') launches++;
      if (p === 'query/sgnodes/roots') return `<sgnodes><Root_Nodes node-count="${launches > 1 ? 2 : 0}"></Root_Nodes></sgnodes>`;
      return ecp(p, method);
    },
  };
  const events: string[] = [];
  once.opts.log = (e) => events.push(e);
  const { repeats } = await compareBuilds(once.opts);
  assert.equal(repeats.length, 2);
  assert.deepEqual(events.filter((e) => e === 'retry'), ['retry']);

  const never = options({ repeats: 1, sceneTimeoutMs: 200, now: Date.now });
  never.opts.device = fakeDevice(1_000_000).device;
  await assert.rejects(compareBuilds(never.opts), (e) => e instanceof RunnerError && e.code === 'scene_timeout');
});

test('compareBuilds retries a profile cut short once, and not past the deadline', async () => {
  // Only the first launch shows its scene late; the retry and the other launches are prompt.
  const late = options({ repeats: 1, now: Date.now, profileSeconds: 1, flow: { name: 'slow', steps: [{ wait: 300 }] } });
  late.opts.device = lateSceneDevice([4, 0]);
  let tries = 0;
  const full = fullCapture(late.opts.capture!.bsprof);
  late.opts.capture!.bsprof = async (o) => {
    tries++;
    return full(o);
  };
  const { repeats } = await compareBuilds(late.opts);
  assert.equal(repeats.length, 2);
  assert.equal(tries, 3);

  const tight = options({ repeats: 1, sceneTimeoutMs: 200, now: Date.now });
  tight.opts.device = fakeDevice(1_000_000).device;
  tight.opts.deadlineMs = Date.now() + 1500; // room for the first try, not for a second
  await assert.rejects(compareBuilds(tight.opts), (e) => e instanceof RunnerError && e.code === 'out_of_time' && /stalled/.test(e.message));
});

test('compareBuilds does not retry a flow that is longer than the profile', async () => {
  const { opts } = options({ repeats: 1, now: Date.now, profileSeconds: 1, flow: { name: 'long', steps: [{ wait: 1100 }] } });
  let tries = 0;
  const full = fullCapture(opts.capture!.bsprof);
  opts.capture!.bsprof = (o) => (tries++, full(o));
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'bad_input' && /flow alone/.test(e.message));
  assert.equal(tries, 1);
});

test('compareBuilds reports texture without a verdict by default; reportOnly {} gates it', async () => {
  const withTexture = (gate?: Record<string, string>) => {
    const { opts } = options({ repeats: 1, ...(gate ? { reportOnly: gate } : {}) });
    const rrm = opts.capture!.rrm!;
    opts.capture!.rrm = (o) => rrm({ ...o, outFile: o.outFile.replace('head', 'hd') }).then((r) => {
      const j = JSON.parse(readFileSync(r.path, 'utf8'));
      if (o.outFile.includes('head')) for (const s of j.session.live.channel_graphics_memory_usage) if (s.texture) s.texture *= 2;
      writeFileSync(o.outFile, JSON.stringify(j));
      return { ...r, path: o.outFile };
    });
    return compareBuilds(opts);
  };
  const def = await withTexture();
  assert.equal(def.report.ok, true);
  assert.deepEqual(def.report.reportOnly.map((r) => r.metric), ['rrm_texture_bytes_peak']);
  const gated = await withTexture({});
  assert.equal(gated.report.ok, false);
  assert.equal(gated.report.rows.find((r) => r.metric === 'rrm_texture_bytes_peak')?.verdict, 'worse');
});

// A stored zip with every entry pointing at one payload, built by hand (fflate won't write one).
function sharedPayloadZip(names: string[], payload: Buffer, claimSize: number) {
  const parts: Buffer[] = [];
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  const crc = zlib.crc32(payload);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(payload.length, 18);
  local.writeUInt32LE(payload.length, 22);
  const first = Buffer.from(names[0]);
  local.writeUInt16LE(first.length, 26);
  parts.push(local, first, payload);
  const cd: Buffer[] = [];
  for (const n of names) {
    const name = Buffer.from(n);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(payload.length, 20);
    c.writeUInt32LE(claimSize, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(0, 42); // every entry points at the first local header
    cd.push(c, name);
  }
  const cdBuf = Buffer.concat(cd);
  const head = Buffer.concat(parts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(head.length, 16);
  return Buffer.concat([head, cdBuf, end]);
}

test('channelVariants counts stored entries by their real size, caps the entry count, and keeps defaults for a partial limits', () => {
  const shared = sharedPayloadZip(['manifest', 'a', 'b'], Buffer.from('title=x\n'.padEnd(400, '#')), 0);
  assert.throws(() => channelVariants(shared, { unzippedBytes: 1000 }), (e) => e instanceof RunnerError && /unzips to more/.test(e.message));
  const many = Buffer.from(zipSync(Object.fromEntries([['manifest', strToU8('title=x\n')], ...Array.from({ length: 20 }, (_, i) => [`f${i}`, strToU8('x')])])));
  assert.throws(() => channelVariants(many, { entries: 10 }), (e) => e instanceof RunnerError && /entries/.test(e.message));
  // A partial limits keeps the other caps: zipBytes alone must not turn the unzipped cap off.
  const big = Buffer.from(zipSync({ manifest: strToU8('title=x\n'), 'big.bin': new Uint8Array(2000) }));
  assert.throws(() => channelVariants(big, { zipBytes: 1_000_000, unzippedBytes: 1000 }), /unzips to more/);
  assert.doesNotThrow(() => channelVariants(big, { zipBytes: 1_000_000 }));
});

test('channelVariants refuses an entry whose content does not match its header', () => {
  const z = Buffer.from(zipSync({ manifest: strToU8('title=x\n'), 'a.bin': new Uint8Array(1000).fill(7) }));
  // Lower the uncompressed size of a.bin in both headers: fflate would hand back a truncated file.
  const lie = Buffer.from(z);
  for (let i = 0; i < lie.length - 4; i++) {
    const sig = lie.readUInt32LE(i);
    if (sig === 0x04034b50 && lie.toString('latin1', i + 30, i + 30 + lie.readUInt16LE(i + 26)) === 'a.bin') lie.writeUInt32LE(10, i + 22);
    if (sig === 0x02014b50 && lie.toString('latin1', i + 46, i + 46 + lie.readUInt16LE(i + 28)) === 'a.bin') lie.writeUInt32LE(10, i + 24);
  }
  assert.throws(() => channelVariants(lie), (e) => e instanceof RunnerError && /does not match its header/.test(e.message));
});

test('channelVariants keeps manifest bytes that are not UTF-8', () => {
  const manifest = Buffer.from('title=Ni\xf1o\nbsprof_enable=0\n', 'latin1');
  const v = channelVariants(Buffer.from(zipSync({ manifest: new Uint8Array(manifest) })));
  const plain = Buffer.from(unzipSync(new Uint8Array(v.plain)).manifest);
  assert.equal(plain.toString('hex'), Buffer.from('title=Ni\xf1o\n', 'latin1').toString('hex'));
});

test('compareBuilds: a retry is refused when a full build and repeat would not fit before the deadline', async () => {
  // The first try stalls fast; a full try needs profileSeconds + rrmSeconds + the flush wait + the scene timeout.
  const { opts } = options({ repeats: 1, now: Date.now, sceneTimeoutMs: 200, profileSeconds: 30, rrmSeconds: 20 });
  opts.device = fakeDevice(1_000_000).device;
  opts.deadlineMs = Date.now() + 60_000; // far more than the stall, far less than a full try
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'out_of_time' && /stalled/.test(e.message));
});

test('channelVariants accepts zips from the zip CLI with non-ASCII names, zip64 and stored entries', { skip: !hasZipCli() }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rpr-zip-'));
  writeFileSync(path.join(dir, 'manifest'), 'title=x\n');
  mkdirSync(path.join(dir, 'images'));
  writeFileSync(path.join(dir, 'images', 'caf\u00e9.png'), 'png');
  for (const flags of [['-qr'], ['-qr0'], ['-qrfz']]) {
    const out = path.join(dir, `c${flags.join('')}.zip`);
    execFileSync('zip', [...flags, out, 'manifest', 'images'], { cwd: dir });
    assert.doesNotThrow(() => channelVariants(readFileSync(out)), flags.join(' '));
  }
});

test('channelVariants strips a bsprof_ line right behind a UTF-8 BOM and keeps the BOM', () => {
  const v = channelVariants(Buffer.from(zipSync({ manifest: new Uint8Array(Buffer.from('\ufeffbsprof_enable=0\ntitle=x\n', 'utf8')) })));
  const plain = Buffer.from(unzipSync(new Uint8Array(v.plain)).manifest);
  assert.equal(plain.toString('utf8'), '\ufefftitle=x\n');
  assert.equal(strFromU8(unzipSync(new Uint8Array(v.profile)).manifest).match(/bsprof_enable=/g)?.length, 1);
});

test('channelVariants keeps entry names: a UTF-8 name without the UTF-8 flag comes back unchanged', { skip: !hasZipCli() }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rpr-names-'));
  writeFileSync(path.join(dir, 'manifest'), 'title=x\n');
  mkdirSync(path.join(dir, 'images'));
  writeFileSync(path.join(dir, 'images', 'café.png'), 'png');
  const out = path.join(dir, 'c.zip');
  execFileSync('zip', ['-qr', out, 'manifest', 'images'], { cwd: dir });
  for (const variant of Object.values(channelVariants(readFileSync(out)))) {
    assert.deepEqual(Object.keys(unzipSync(new Uint8Array(variant))).sort(), ['images/', 'images/café.png', 'manifest']);
  }
});

test('channelVariants refuses an entry name that is neither flagged UTF-8 nor valid UTF-8', () => {
  // A legacy code page name (0x82 is é in CP437): installing it under any guessed name would change the build.
  const z = Buffer.from(zipSync({ manifest: strToU8('title=x\n'), 'café.png': strToU8('png') }));
  const bad = Buffer.from(z);
  for (let i = 0; i < bad.length - 4; i++) {
    const sig = bad.readUInt32LE(i);
    const at = sig === 0x04034b50 ? [i + 6, i + 26, i + 30] : sig === 0x02014b50 ? [i + 8, i + 28, i + 46] : undefined;
    if (!at) continue;
    const [flagAt, lenAt, nameAt] = at;
    const name = bad.subarray(nameAt, nameAt + bad.readUInt16LE(lenAt));
    if (name.toString('utf8') !== 'café.png') continue;
    bad.writeUInt16LE(bad.readUInt16LE(flagAt) & ~0x800, flagAt); // no UTF-8 flag
    Buffer.from([0x63, 0x61, 0x66, 0x82, 0x2e, 0x70, 0x6e, 0x67, 0x20]).subarray(0, name.length).copy(name); // "caf\x82.png " cut to length
  }
  assert.throws(() => channelVariants(bad), (e) => e instanceof RunnerError && /not UTF-8/.test(e.message) && e.message.includes('caf\\u0082.png'));
});

/** A stored zip built by hand: entries of [raw name bytes, data, UTF-8 flag]. */
function rawZip(entries: [Buffer, Buffer, boolean][]) {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data, utf8] of entries) {
    const crc = zlib.crc32(data);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0);
    l.writeUInt16LE(20, 4);
    l.writeUInt16LE(utf8 ? 0x800 : 0, 6);
    l.writeUInt32LE(crc, 14);
    l.writeUInt32LE(data.length, 18);
    l.writeUInt32LE(data.length, 22);
    l.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(utf8 ? 0x800 : 0, 8);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(offset, 42);
    locals.push(l, name, data);
    central.push(c, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
const MANIFEST: [Buffer, Buffer, boolean] = [Buffer.from('manifest'), Buffer.from('title=x\n'), false];

test('channelVariants refuses names fflate would merge or drop, and flagged names that are not UTF-8', () => {
  const clash = rawZip([MANIFEST, [Buffer.from('caf\u00c3\u00a9.png', 'utf8'), Buffer.from('a'), true], [Buffer.from([0x63, 0x61, 0x66, 0xc3, 0xa9, 0x2e, 0x70, 0x6e, 0x67]), Buffer.from('b'), false]]);
  assert.throws(() => channelVariants(clash), (e) => e instanceof RunnerError && /two entries|clashing/.test(e.message));
  const twice = rawZip([MANIFEST, [Buffer.from('a.png'), Buffer.from('a'), false], [Buffer.from('a.png'), Buffer.from('b'), false]]);
  assert.throws(() => channelVariants(twice), (e) => e instanceof RunnerError && /two entries/.test(e.message));
  // Different fflate keys (`café.png` flagged, `cafÃ©.png` not), one real name.
  const sameReal = rawZip([MANIFEST, [Buffer.from('caf\u00e9.png'), Buffer.from('a'), true], [Buffer.from('caf\u00e9.png'), Buffer.from('b'), false]]);
  assert.throws(() => channelVariants(sameReal), (e) => e instanceof RunnerError && /two entries/.test(e.message));
  const proto = rawZip([MANIFEST, [Buffer.from('__proto__'), Buffer.from('a'), false]]);
  assert.throws(() => channelVariants(proto), (e) => e instanceof RunnerError && /clashing/.test(e.message));
  const flaggedBad = rawZip([MANIFEST, [Buffer.from([0x63, 0x61, 0x66, 0xff, 0x2e, 0x70, 0x6e, 0x67]), Buffer.from('a'), true]]);
  assert.throws(() => channelVariants(flaggedBad), (e) => e instanceof RunnerError && /not UTF-8/.test(e.message));
});

test('channelVariants keeps a BOM at the start of an entry name', () => {
  const bomName = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('x.png')]);
  const out = channelVariants(rawZip([MANIFEST, [bomName, Buffer.from('a'), false]])).plain;
  // Read the raw bytes: fflate's own reader would strip the BOM again.
  assert.ok(out.includes(bomName), 'the name keeps its BOM bytes');
});

test('compareBuilds warms the device up once, without the profiler, before the first measurement', async () => {
  const { opts, calls } = options({ repeats: 1, warmUpMs: 1000 });
  const events: [string, Record<string, unknown>][] = [];
  opts.log = (e, d) => events.push([e, d]);
  await compareBuilds(opts);
  const installs = calls.filter((c) => c.startsWith('install'));
  assert.deepEqual(installs.slice(0, 2), ['install plain', 'install profile']);
  assert.equal(installs.length, 5);
  assert.deepEqual(events.filter(([e]) => e === 'warm-up').length, 1);
});

test('compareBuilds: a warm-up that never shows a scene throws scene_timeout with what ECP last said', async () => {
  const { opts } = options({ repeats: 1, warmUpMs: 700, sceneTimeoutMs: 300, now: Date.now });
  opts.device = fakeDevice(1_000_000).device;
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'scene_timeout' && /last: 0 root nodes, active app: dev/.test(e.message));
});

test('compareBuilds: a scene_timeout comes even when the active-app query hangs', async () => {
  const { opts } = options({ repeats: 1, warmUpMs: 200, now: Date.now });
  const dev = fakeDevice(1_000_000).device;
  // The active-app query hangs once the scene wait has begun (the launch step still gets its answer).
  let polled = false;
  opts.device = {
    ...dev,
    ecp: (p: string, m?: 'GET' | 'POST') => {
      if (p === 'query/sgnodes/roots') polled = true;
      return p === 'query/active-app' && polled ? new Promise<string>(() => {}) : dev.ecp(p, m);
    },
  };
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'scene_timeout' && /active app: none/.test(e.message));
});

test('typicalTryMs: about 3 minutes with the defaults; warmUpAllowanceMs: 150 s', () => {
  assert.equal(typicalTryMs(), 170_000);
  assert.equal(typicalTryMs(40, 20), 180_000);
  assert.equal(warmUpAllowanceMs(), 150_000);
});

test('compareBuilds checks the deadline before the warm-up too', async () => {
  const { opts, calls } = options({ repeats: 1, warmUpMs: 1000, now: Date.now });
  opts.deadlineMs = Date.now() + 1000;
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'out_of_time');
  assert.equal(calls.filter((c) => c.startsWith('install')).length, 0);
});

test('compareBuilds cuts a warm-up that would run past the deadline, with out_of_time', async () => {
  const { opts } = options({ repeats: 1, warmUpMs: 60_000, now: Date.now });
  opts.device = fakeDevice(1_000_000).device; // never a scene
  opts.deadlineMs = Date.now() + 2 * 170_000 + 1500; // room for about 1.5 s of warm-up
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'out_of_time' && /cut at/.test(e.message));
});

test('compareBuilds warm-up: a launch that stalls is left with Home, and the next launch shows the scene', async () => {
  const { opts } = options({ repeats: 1, warmUpMs: 10_000, sceneTimeoutMs: 300, now: Date.now });
  let launches = 0;
  const dev = fakeDevice(0).device;
  const keys: string[] = [];
  opts.device = {
    ...dev,
    keypress: async (k: string) => void keys.push(k),
    ecp: async (p: string, m?: 'GET' | 'POST') => {
      if (m === 'POST' && p === 'launch/dev') launches++;
      if (p === 'query/sgnodes/roots') return `<sgnodes><Root_Nodes node-count="${launches >= 2 ? 2 : 0}"></Root_Nodes></sgnodes>`;
      return dev.ecp(p, m);
    },
  };
  const events: [string, Record<string, unknown>][] = [];
  opts.log = (e, d) => events.push([e, d]);
  await compareBuilds(opts);
  assert.equal(events.find(([e]) => e === 'warm-up')?.[1].launches, 2);
  assert.equal(events.filter(([e]) => e === 'warm-up retry').length, 1);
  assert.equal(keys[0], 'Home');
});

test('compareBuilds warm-up: a no-scene device with a frozen clock still ends, and a failed launch step is relaunched', async () => {
  const frozen = options({ repeats: 1, warmUpMs: 700, sceneTimeoutMs: 300 }); // options() keeps its frozen fake clock
  frozen.opts.device = fakeDevice(1_000_000).device;
  await assert.rejects(compareBuilds(frozen.opts), (e) => e instanceof RunnerError && e.code === 'scene_timeout');

  const { opts } = options({ repeats: 1, warmUpMs: 10_000, sceneTimeoutMs: 300 });
  const dev = fakeDevice(0).device;
  let posts = 0;
  opts.device = {
    ...dev,
    // The first launch request fails, so the launch step fails; the next one works.
    ecp: async (p: string, m?: 'GET' | 'POST') => {
      if (m === 'POST' && p === 'launch/dev' && posts++ === 0) throw new Error('launch refused');
      return dev.ecp(p, m);
    },
  };
  const events: [string, Record<string, unknown>][] = [];
  opts.log = (e, d) => events.push([e, d]);
  await compareBuilds(opts);
  assert.ok(events.some(([e, d]) => e === 'warm-up retry' && /launch refused/.test(String(d.reason))));
  assert.equal(events.find(([e]) => e === 'warm-up')?.[1].launches, 2);
});

test('compareBuilds warm-up: a launch that always fails stops after 2 retries with flow_failed', async () => {
  const { opts } = options({ repeats: 1, warmUpMs: 60_000, sceneTimeoutMs: 300 });
  const dev = fakeDevice(0).device;
  let posts = 0;
  opts.device = {
    ...dev,
    ecp: async (p: string, m?: 'GET' | 'POST') => {
      if (m === 'POST' && p === 'launch/dev') {
        posts++;
        throw new Error('launch forbidden');
      }
      return dev.ecp(p, m);
    },
  };
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'flow_failed' && /launch forbidden/.test(e.message));
  assert.equal(posts, 3);
});

test('compareBuilds warms up by default', async () => {
  const { opts, calls } = options({ repeats: 1 });
  delete (opts as { warmUpMs?: number }).warmUpMs;
  const events: string[] = [];
  opts.log = (e) => events.push(e);
  await compareBuilds(opts);
  assert.ok(events.includes('warm-up'));
  assert.equal(calls.filter((c) => c.startsWith('install')).length, 5);
});

test('compareBuilds warm-up logs a Home press that fails, then still relaunches', async () => {
  const { opts } = options({ repeats: 1, warmUpMs: 10_000, sceneTimeoutMs: 300, now: Date.now });
  let launches = 0;
  const dev = fakeDevice(0).device;
  opts.device = {
    ...dev,
    keypress: async (k: string) => {
      if (k === 'Home') throw new Error('key refused');
    },
    ecp: async (p: string, m?: 'GET' | 'POST') => {
      if (m === 'POST' && p === 'launch/dev') launches++;
      if (p === 'query/sgnodes/roots') return `<sgnodes><Root_Nodes node-count="${launches >= 2 ? 2 : 0}"></Root_Nodes></sgnodes>`;
      return dev.ecp(p, m);
    },
  };
  const events: [string, Record<string, unknown>][] = [];
  opts.log = (e, d) => events.push([e, d]);
  await compareBuilds(opts);
  assert.ok(events.some(([e, d]) => e === 'warm-up home failed' && /key refused/.test(String(d.error))));
  assert.equal(events.find(([e]) => e === 'warm-up')?.[1].launches, 2);
});

test('compareBuilds: a channel that exits during the flow throws channel_exited, with no retry', async () => {
  // The capture ends after 30 ms of a 30 s profile while the flow still runs: the channel is gone.
  const { opts } = options({ repeats: 1, now: Date.now, flow: { name: 'slow', steps: [{ wait: 300 }] } });
  let tries = 0;
  const real = opts.capture!.bsprof!;
  opts.capture!.bsprof = async (o) => (tries++, real(o));
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'channel_exited');
  assert.equal(tries, 1);
});

test('compareBuilds: ECP refusing the scene query stops at once with ecp_forbidden', async () => {
  const { opts, calls } = options({ repeats: 1 });
  const dev = opts.device;
  opts.device = { ...dev, ecp: async (p: string, m?: 'GET' | 'POST') => {
    if (p === 'query/sgnodes/roots') throw Object.assign(new Error('ECP answered 403'), { code: 'ecp_forbidden' });
    return dev.ecp(p, m);
  } };
  const started = Date.now();
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'ecp_forbidden' && /Permissive/.test(e.message));
  assert.ok(Date.now() - started < 5000, 'no waiting out the scene timeout');
  assert.equal(calls.filter((c) => c.startsWith('install')).length, 1);
});

test('compareBuilds: a scene_timeout names the last ECP error', async () => {
  const { opts } = options({ repeats: 1, sceneTimeoutMs: 300, now: Date.now });
  const dev = fakeDevice(0).device;
  opts.device = { ...dev, ecp: async (p: string, m?: 'GET' | 'POST') => {
    if (p === 'query/sgnodes/roots') throw new Error('connect ECONNREFUSED');
    return dev.ecp(p, m);
  } };
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'scene_timeout' && /last error: connect ECONNREFUSED/.test(e.message));
});

test('compareBuilds: a failed flow aborts its capture instead of waiting it out', async () => {
  for (const phase of ['profile', 'rrm'] as const) {
    const { opts } = options({ repeats: 1, now: Date.now });
    let aborted = false;
    const waitAbort = (signal?: AbortSignal) => new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error('not aborted in time')), 10_000);
      signal?.addEventListener('abort', () => { clearTimeout(t); aborted = true; reject(new Error('aborted')); });
    });
    if (phase === 'profile') opts.capture!.bsprof = (o) => waitAbort(o.signal) as never;
    else opts.capture!.rrm = (o) => waitAbort(o.signal) as never;
    let presses = 0;
    // Profile flow press 1; the Resource Monitor loop's first press is 2.
    const failAt = phase === 'profile' ? 1 : 2;
    opts.device = { ...opts.device, keypress: async () => { if (++presses === failAt) throw new Error('device gone'); } };
    const started = Date.now();
    await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'flow_failed');
    assert.equal(aborted, true, phase);
    assert.ok(Date.now() - started < 5000, `${phase}: the capture was not waited out`);
  }
});

test('compareBuilds: a scene_timeout leaves out an ECP error that later answers replaced', async () => {
  const { opts } = options({ repeats: 1, sceneTimeoutMs: 600, now: Date.now });
  const dev = fakeDevice(0).device;
  let polls = 0;
  opts.device = { ...dev, ecp: async (p: string, m?: 'GET' | 'POST') => {
    if (p === 'query/sgnodes/roots') {
      polls++;
      if (polls === 1) throw Object.assign(new Error('ECP answered 403'), { code: 'other' });
      return '<sgnodes><Root_Nodes node-count="0"></Root_Nodes></sgnodes>';
    }
    return dev.ecp(p, m);
  } };
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'scene_timeout' && !/last error/.test(e.message) && /last: 0 root nodes/.test(e.message));
});

/**
 * The fake device with a player. Content starts `delays[n]` polls after the n-th deep link on the plain
 * install (the last one repeats) and `profileDelay` polls after one on the profiler install; Back stops it.
 */
function playerOptions(over: Partial<CompareBuildsOptions> = {}, delays = [0], profileDelay = 0) {
  const { opts, calls } = options({
    repeats: 1,
    flow: { name: 'vod', steps: [{ play: { contentId: 'movie=1', mediaType: 'movie' }, metric: 'vod_start_ms', everyMs: 100 }, { press: 'Back' }] },
    ...over,
  });
  const inner = opts.device;
  let pos: number | undefined;
  let links = 0;
  opts.device = {
    ...inner,
    install: async (z, n) => { links = 0; pos = undefined; return inner.install(z, n); },
    keypress: async (k) => { if (k === 'Back') pos = undefined; return inner.keypress(k); },
    ecp: async (p, m) => {
      if (p.startsWith('input?')) {
        const profiling = calls.filter((c) => c.startsWith('install')).at(-1) === 'install profile';
        pos = -100 * (profiling ? profileDelay : delays[Math.min(links++, delays.length - 1)]);
      }
      if (p !== 'query/media-player') return inner.ecp(p, m);
      if (pos === undefined || (pos += 100) <= 0) return '<player state="close"/>';
      return `<player state="play"><position>${pos} ms</position><duration>90000 ms</duration></player>`;
    },
  };
  const bsprof = opts.capture!.bsprof!;
  opts.capture!.bsprof = async (o) => { await new Promise((r) => setTimeout(r, 1_500)); return bsprof(o); };
  return { opts, calls };
}
/** A Resource Monitor session that ends once the flow has looped `n` times. */
const untilLoops = (opts: CompareBuildsOptions, calls: string[], n: number) => {
  const rrm = opts.capture!.rrm!;
  opts.capture!.rrm = async (o) => {
    const from = calls.length;
    const session = rrm(o); // first: it sets the fake clock back
    while (calls.slice(from).filter((c) => c === 'key Back').length < n) await new Promise((r) => setTimeout(r, 5));
    return session;
  };
};

test('compareBuilds: a start time is the median of the loops on the plain install, without a verdict by default', async () => {
  // Loops of about 100, 900 and 300 ms; on the profiler install, about 700 ms.
  const { opts, calls } = playerOptions({}, [0, 8, 2], 6);
  untilLoops(opts, calls, 3);
  const { report, repeats } = await compareBuilds(opts);
  for (const r of repeats) assert.ok(r.metrics.vod_start_ms >= 290 && r.metrics.vod_start_ms < 600, String(r.metrics.vod_start_ms));
  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.reportOnly.map((r) => r.metric).sort(), ['rrm_texture_bytes_peak', 'vod_start_ms']);
  assert.ok(!report.rows.some((r) => r.metric === 'vod_start_ms'));
});

test('compareBuilds gates a start time when the caller passes its own reportOnly', async () => {
  const { opts } = playerOptions({ reportOnly: {} });
  const { report } = await compareBuilds(opts);
  assert.ok(report.rows.some((r) => r.metric === 'vod_start_ms'));
});

/** A player that never plays, and a profile that ends after `ms`. */
function neverPlays(ms: number, over: Partial<CompareBuildsOptions> = {}) {
  const { opts, calls } = options({ repeats: 1, flow: { name: 'vod', steps: [{ play: { contentId: 'movie=1', mediaType: 'movie' }, timeoutMs: 20_000, everyMs: 100 }] }, ...over });
  const { ecp } = opts.device;
  opts.device.ecp = async (p, m) => (p === 'query/media-player' ? '<player state="close"/>' : ecp(p, m));
  const bsprof = opts.capture!.bsprof!;
  opts.capture!.bsprof = async (o) => { await new Promise((r) => setTimeout(r, ms)); return bsprof(o); };
  return { opts, calls };
}

test('compareBuilds: content that never plays fails the flow when the profile ends, with no retry', async () => {
  const { opts, calls } = neverPlays(1_000, { profileSeconds: 1 });
  const started = Date.now();
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'flow_failed' && /the 1 s profile ended first.*content to play \(last: close/.test(e.message));
  assert.ok(Date.now() - started < 10_000); // not the step's 20 s
  assert.equal(calls.filter((c) => c === 'install profile').length, 1);
});

test('compareBuilds: a channel that exits during a play step throws channel_exited at once', async () => {
  const { opts, calls } = neverPlays(300, { profileSeconds: 30 });
  const started = Date.now();
  await assert.rejects(compareBuilds(opts), { code: 'channel_exited' });
  assert.ok(Date.now() - started < 10_000);
  assert.equal(calls.filter((c) => c === 'install profile').length, 1);
});

test('compareBuilds: a scene so late that the profile ends during a play step is tried once more', async () => {
  const { opts, calls } = neverPlays(1_000, { profileSeconds: 1 });
  const { ecp } = opts.device;
  let launched = 0;
  opts.device.ecp = async (p, m) => {
    if (p === 'launch/dev') launched = Date.now();
    if (p === 'query/sgnodes/roots' && Date.now() - launched < 500) return '<sgnodes><Root_Nodes node-count="0"></Root_Nodes></sgnodes>';
    return ecp(p, m);
  };
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'profile_too_short' && /last: close/.test(e.message));
  assert.equal(calls.filter((c) => c === 'install profile').length, 2);
});

test('compareBuilds: a profile capture that fails during a play step passes its own error on', async () => {
  const { opts } = neverPlays(0);
  opts.capture!.bsprof = async () => { await new Promise((r) => setTimeout(r, 200)); throw new Error('profiler stream broke'); };
  await assert.rejects(compareBuilds(opts), /profiler stream broke/);
});

const gone = () => Object.assign(new Error('RCE answered 503 to installer plugin_install: connection termination'), { status: 503 });

test('compareBuilds retries an install and a delete that the device could not be reached for', async () => {
  const logs: string[] = [];
  const { opts, calls } = options({ repeats: 1, installRetryMs: 1, log: (e, d) => logs.push(`${e} ${JSON.stringify(d)}`) });
  const { install, deleteDevChannel } = opts.device;
  let installs = 0;
  let deletes = 0;
  opts.device.install = async (z, n) => { if (++installs === 1) throw gone(); return install(z, n); };
  opts.device.deleteDevChannel = async () => { if (++deletes === 2) throw Object.assign(new Error('socket hang up'), { code: 'network' }); return deleteDevChannel!(); };
  const { repeats } = await compareBuilds(opts);
  assert.equal(repeats.length, 2);
  assert.equal(calls.filter((c) => c.startsWith('install')).length, 4);
  assert.equal(logs.filter((l) => l.startsWith('install retry')).length, 2);
  assert.match(logs.find((l) => l.startsWith('install retry')) ?? '', /503/);
});

test('compareBuilds gives up on an install after 4 tries, and at once on an error a retry would not fix', async () => {
  for (const [error, tries] of [[gone(), 4], [Object.assign(new Error('the device did not install x'), { status: 200, code: 'install_failed' }), 1], [Object.assign(new Error('wrong dev password'), { status: 401 }), 1]] as const) {
    const { opts } = options({ repeats: 1, installRetryMs: 1 });
    let n = 0;
    opts.device.install = async () => { n++; throw error; };
    await assert.rejects(compareBuilds(opts), (e) => e === error);
    assert.equal(n, tries, error.message);
  }
});

test('compareBuilds does not retry an install past the deadline', async () => {
  const { opts } = options({ repeats: 1, installRetryMs: 60_000 });
  opts.deadlineMs = opts.now!() + 30_000;
  let n = 0;
  opts.device.install = async () => { n++; throw gone(); };
  await assert.rejects(compareBuilds(opts), /503/);
  assert.equal(n, 1);
});

test('compareBuilds with profileSeconds 0 never profiles: one plain install per build, no profiler metrics owed', async () => {
  const { opts, calls } = playerOptions({ profileSeconds: 0 });
  opts.capture!.bsprof = async () => { throw new Error('must not profile'); };
  const { report, repeats } = await compareBuilds(opts);
  assert.deepEqual(calls.filter((c) => c.startsWith('install')), ['install plain', 'install plain']);
  assert.deepEqual(report.missing, []);
  assert.ok(repeats.every((r) => r.bsprofPath === undefined && r.metrics.vod_start_ms > 0 && !Object.keys(r.metrics).some((m) => m.startsWith('bsprof_'))));
  assert.ok(typicalTryMs(0) < typicalTryMs(1) - 30_000); // no second install either
});

test('compareBuilds without a profile: a stalled try is repeated if one install and one scene wait still fit', async () => {
  const { opts, calls } = options({ repeats: 1, now: Date.now, sceneTimeoutMs: 200, profileSeconds: 0, rrmSeconds: 20 });
  opts.device = { ...fakeDevice(1_000_000).device, install: async () => void calls.push('install') };
  // Room for the 155 s of one try without a profile, not for the 215 s that two installs would take.
  opts.deadlineMs = Date.now() + 185_000;
  await assert.rejects(compareBuilds(opts), { code: 'scene_timeout' });
  assert.equal(calls.filter((c) => c === 'install').length, 2);
});

const HOME = '<active-app><app id="562859" type="home">Roku Dynamic Menu</app></active-app>';
/** The app in front after the first `n` key presses on the plain install of `head`; `answers` come first, one per query. */
function exitsAfter(opts: CompareBuildsOptions, n: number, front: string, answers: string[] = []) {
  const { ecp, keypress, install } = opts.device;
  let head = false;
  let keys = 0;
  opts.device.install = async (z, name) => { head = name === 'head-1-plain.zip'; return install(z, name); };
  opts.device.keypress = async (k) => { if (head) keys++; return keypress(k); };
  opts.device.ecp = async (p, m) => (p === 'query/active-app' && head && keys >= n ? answers.shift() ?? front : ecp(p, m));
}

test('compareBuilds: a channel that exits during the Resource Monitor loop throws channel_exited, with or without a profile', async () => {
  for (const profileSeconds of [0, 30]) {
    for (const front of [HOME, '<active-app><app>Roku</app></active-app>']) {
      const { opts, calls } = options({ repeats: 1, profileSeconds }); // a flow of one key press: nothing in it polls
      exitsAfter(opts, 1, front);
      await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'channel_exited' && /Resource Monitor/.test(e.message), front);
      assert.equal(calls.filter((c) => c === 'install plain').length, 2, 'no retry');
    }
  }
});

test('compareBuilds: a play step that fails because the channel exited says so', async () => {
  const { opts } = options({ repeats: 1, profileSeconds: 0, flow: { name: 'vod', steps: [{ press: 'Down' }, { play: { contentId: 'a', mediaType: 'movie' }, timeoutMs: 300, everyMs: 100 }] } });
  const { ecp } = opts.device;
  let left = false;
  opts.device.ecp = async (p, m) => (p === 'query/media-player' ? '<player state="close"/>' : p === 'query/active-app' && left ? HOME : ecp(p, m));
  opts.device.keypress = async () => { left = true; };
  await assert.rejects(compareBuilds(opts), (e) => e instanceof RunnerError && e.code === 'channel_exited' && /content to play/.test(e.message));
});

test('compareBuilds: an active-app answer it cannot read is asked again, and is never taken for a running channel', async () => {
  const ok = options({ repeats: 1, profileSeconds: 0 });
  exitsAfter(ok.opts, 1, '<active-app><app id="dev">F</app></active-app>', ['', '<active-app><app']);
  assert.equal((await compareBuilds(ok.opts)).repeats.length, 2);
  const never = options({ repeats: 1, profileSeconds: 0 });
  exitsAfter(never.opts, 1, '');
  await assert.rejects(compareBuilds(never.opts), (e) => e instanceof RunnerError && e.code === 'flow_failed' && /still runs/.test(e.message));
});

test('compareBuilds retries 502 and 504 too, and pauses between tries', async () => {
  for (const status of [502, 504]) {
    const { opts } = options({ repeats: 1, profileSeconds: 0, installRetryMs: 60 });
    const { install } = opts.device;
    const at: number[] = [];
    opts.device.install = async (z, n) => { at.push(Date.now()); if (at.length <= 2) throw Object.assign(new Error('x'), { status }); return install(z, n); };
    await compareBuilds(opts);
    assert.ok(at[1] - at[0] >= 55 && at[2] - at[1] >= 55, String(at));
  }
});

test('compareBuilds: an install is retried only if the rest of the try still fits before the deadline', async () => {
  const { opts } = options({ repeats: 1, profileSeconds: 0, installRetryMs: 1 });
  opts.deadlineMs = opts.now!() + typicalTryMs(0) - 5_000; // not over yet, but a try no longer fits
  let n = 0;
  opts.device.install = async () => { n++; throw gone(); };
  await assert.rejects(compareBuilds(opts), /503/);
  assert.equal(n, 1);
});

test('compareBuilds: time lost to install retries does not count as the length of a try', async () => {
  const { opts } = options({ repeats: 1, profileSeconds: 0, installRetryMs: 1 });
  // A clock of its own: a failed install takes 200 s, a whole try 100 s.
  let t = 0;
  opts.now = () => t;
  const { install } = opts.device;
  let n = 0;
  opts.device.install = async (z, name) => { if (++n === 1) { t += 200_000; throw gone(); } return install(z, name); };
  opts.capture!.rrm = async (o) => { t += 100_000; copyFileSync(RRM, o.outFile); return { path: o.outFile, bytes: 1, flushed: true } as never; };
  const done: string[] = [];
  opts.onRepeat = (r) => { done.push(r.build); };
  opts.deadlineMs = 200_000 + 100_000 + 150_000; // after base-1 there is room for 150 s, not for 300 s
  await compareBuilds(opts);
  assert.deepEqual(done, ['base', 'head']);
});

test('compareBuilds warms up with an install that Home really closes', async () => {
  const { opts } = options({ repeats: 1, profileSeconds: 0, warmUpMs: 1_000, base: zipOf('title=x\nsdk_instant_resume=1\n') });
  const { install } = opts.device;
  const manifests: Record<string, string> = {};
  opts.device.install = async (z, n) => { manifests[n as string] = manifestOf(z); return install(z, n); };
  await compareBuilds(opts);
  assert.doesNotMatch(manifests['warm-up.zip'], /sdk_instant_resume|bsprof_/);
  assert.match(manifests['base-1-plain.zip'], /^sdk_instant_resume=1$/m);
});
