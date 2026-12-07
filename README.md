# roku-perf-runner

Runs scripted flows on a Roku channel, on a [Roku Cloud Emulator](https://developer.roku.com/) (RCE) Cloud Device or any device that takes ECP, and compares two builds metric by metric. It builds on [roku-rce](https://www.npmjs.com/package/roku-rce) (device control) and [roku-perf](https://www.npmjs.com/package/roku-perf) (profiler and Resource Monitor capture).

> **Not affiliated with Roku.**

Status: 0.4.x. Flows, metrics, the report, `compareBuilds` and the CLI work. The first consumer's VOD, live and browse flows give complete reports on a Cloud Device. M2 (first consumer) is in progress (see `docs/ROADMAP.md`).

## Install

```sh
npm install roku-perf-runner roku-rce
```

Node.js 22.2 or later. The example below drives an RCE Cloud Device with [roku-rce](https://www.npmjs.com/package/roku-rce); any object with `keypress` and `ecp` works as the device.

## In a CI step

```sh
npx roku-perf-runner compare --base previous.zip --head candidate.zip --flow flow.json --out out
```

It starts one Cloud Device Run from `RCE_DEVICE` and `RCE_SNAPSHOT` (with `RCE_TOKEN` and `RCE_DEV_PASSWORD`), runs `compareBuilds` (see below), always stops the Run, and writes `out/repeats.jsonl`, `out/report.json` and `out/report.md`, plus the GitHub job summary. Exit codes: 0 pass, 1 the report failed (a metric worse or missing), 2 could not compare (bad arguments, a device error, a stray error, or a stop that may have left the Run billing), 130 or 143 when the job is cancelled (SIGINT or SIGTERM; the Run is stopped first). Options: `--repeats` (default 3), `--threshold` (5), `--profile-seconds` (30; 0 skips the profiler), `--report-only a,b` (metrics to show without a verdict, see Report), `--max-minutes` (the Run's cap, 10 to 120, default 25; the comparison stops 2 min before it, and a cap too short for one repeat with the given `--profile-seconds` is refused: about 13 min with the defaults). `flow.json` is a flow as below. In code, `runOnRce(options, body)` gives the same Run handling; after a stray error it exits with `errorExitCode` (default 1; the CLI passes 2).

## Flows

A flow is a name and a list of 1 to 200 steps. Each step has exactly one action. Times are in ms, at most 600 000 (10 min); `everyMs` is at least 100.

| Step | What it does |
| --- | --- |
| `{ launch: 'dev' }` | ECP `launch/<id>` (the sideloaded channel is `dev`; store channels use their numeric id). |
| `{ press: 'Down', times?: 3, gapMs?: 250 }` | Presses a remote key `times` times (1 to 50), `gapMs` apart. `Lit_a` types one character. |
| `{ wait: 1000 }` | Waits a fixed time in ms. |
| `{ until: { activeApp: 'dev' }, timeoutMs?: 10000, everyMs?: 500 }` | Polls ECP until the active app (or `{ mediaState: 'play' }`) matches. The step fails (its `error` starts with `timeout after`) after `timeoutMs` (up to 1 s later, so a slow last probe can still answer). |
| `{ open: { contentId: 'section=home', mediaType: 'special' } }` | Sends the deep link to the running channel (ECP `input`) and goes on at once. It opens a page, or leaves one that keeps playing after Back, such as a live guide. |
| `{ play: { contentId: 'movie=1', mediaType: 'movie' }, metric?: 'vod_start_ms', minDurationMs?: 10000, timeoutMs?: 60000, everyMs?: 250 }` | Waits up to 10 s for earlier playback to stop, sends the deep link to the running channel (ECP `input`), and waits until content plays: live or longer than `minDurationMs`, with a position that moves. A splash video or an error screen does not count. ECP can't tell which video plays: a separate ad or an autoplay preview longer than `minDurationMs` does count, so raise it (up to 600000) for long content. `timeoutMs` covers the whole step. `metric` names the start time, from the link to the poll that saw the position move. |

A playback flow that can loop. `compareBuilds` runs it again and again, so it must stop what it started (with Back, or with `open` to another page if Back leaves the video playing):

```json
{
  "name": "vod",
  "steps": [
    { "wait": 12000 },
    { "play": { "contentId": "movie=1", "mediaType": "movie" }, "metric": "vod_start_ms", "minDurationMs": 600000 },
    { "wait": 20000 },
    { "press": "Back" }
  ]
}
```

The first `wait` lets the channel reach its Home screen after a launch. `minDurationMs: 600000` is for live or a title longer than 10 min; lower it for a shorter one. Set `profileSeconds` (`--profile-seconds`) above the launch plus the flow's whole length: 90 leaves this one about 55 s for the launch and the start of playback. Raise it for a slower channel. The profiler can make a large channel several times slower: if playback no longer starts in time, set it to 0 to skip the profiler and compare start times and Resource Monitor metrics only.

```js
import { RceClient } from 'roku-rce';
import { runFlow, validateFlow } from 'roku-perf-runner';

const rce = new RceClient({ token: process.env.RCE_TOKEN });
const device = await rce.waitUntilReady((await rce.findDevice('perf-poc-1')).id); // already started
const flow = validateFlow(JSON.parse(flowJson)); // throws bad_flow before anything is sent

const result = await runFlow(rce.instance(device), flow);
// { name, ok, ms, steps: [{ step, ms, error? }], metrics: { vod_start_ms: … } }; stops at the first failed step
// options: { callTimeoutMs } bounds each key press, launch and deep link (default 30000); { signal } stops a step that polls
```

`runFlow` takes any object with `keypress(key)` and `ecp(path, method)`, so a LAN device works with a small wrapper. Keys and channel ids are checked before anything is sent: a flow file can't reach other ECP paths.

The `until` probes use two exported readers you can call on any ECP answer: `activeAppId(xml)` (the app id from `query/active-app`, `undefined` on the Home screen) and `mediaState(xml)` (the `state` from `query/media-player`: `play`, `pause`, `buffer`, `close`, …). Both return `undefined` for garbage. `play` uses two more on `query/media-player`: `contentPosition(xml, minDurationMs?)` (the position in ms while content plays, else `undefined`) and `playerSettled(xml, minDurationMs?)` (whether no content plays or loads).

## Compare two builds

```js
import { appendFileSync, readFileSync } from 'node:fs';
import { compareBuilds, reportMarkdown } from 'roku-perf-runner';

// `instance` is a running roku-rce RceInstance; `target` is the same device for roku-perf.
const { report } = await compareBuilds({
  device: instance,
  target: { instanceUrl, token },
  base: readFileSync('previous.zip'),
  head: readFileSync('candidate.zip'),
  flow: { name: 'browse', steps: [{ press: 'Down', times: 6, gapMs: 1000 }, { press: 'Up', times: 6, gapMs: 1000 }] },
  outDir: 'out',
  repeats: 3, // default
  rceStartedAtMs: runStartedAt, // optional: puts the RCE minutes in the report
  deadlineMs: runStartedAt + 23 * 60_000, // optional: stop cleanly before the Run's cap
  onRepeat: (r) => appendFileSync('out/repeats.jsonl', JSON.stringify(r) + '\n'), // optional
});
console.log(reportMarkdown(report));
process.exitCode = report.ok ? 0 : 1;
```

Pass one channel zip per build. First it warms the device up once: it launches the base build without the profiler and waits for its scene; a launch that shows none within `sceneTimeoutMs` is left with Home and launched again, for up to `warmUpMs` (default 4 min; `0` skips the warm-up). A Cloud Device just booted sometimes runs no BrightScript on its first launches. To size a Run yourself, `typicalTryMs()` estimates one build and repeat and `warmUpAllowanceMs()` the warm-up. Then, for each repeat (base and head in ABBA order), it:
1. deletes the old dev channel when the device can (`deleteDevChannel`, as on roku-rce), installs the build with the profiler keys (roku-perf's `withBsprof`, without line data) and without `sdk_instant_resume` (a profile closes only when Home exits the channel), launches it, waits until ECP shows the scene, and profiles one run of the flow (`profileSeconds`, default 30, 0 skips this step; the flow must end before the capture does, and a flow that alone takes longer throws `bad_input`). If the capture ends while a step still polls, the error is `channel_exited` (the channel closed early), `profile_too_short` (a late scene; tried once more) or `flow_failed`. The profiler totals cover the whole capture: channel start, the flow, the idle tail and the Home that ends it;
2. installs the build with every `bsprof_*` line removed, launches it, waits for the scene, and loops the flow for a whole Resource Monitor session (about 60 s). A profiler build with no profiler client can take about 60 s to show its scene, and the profiler adds its own overhead. Start times (`play` steps with a `metric`) come from here: the median of the loops.

Only Resource Monitor samples taken while the flow looped count, a session that did not flush counts no panel, and the report needs every profiler metric (unless `profileSeconds` is 0) and every Resource Monitor panel in every repeat (see Report). An install the device can't be reached for (502, 503, 504 or a network error) is tried up to 4 times, `installRetryMs` apart (default 5000), but only if the rest of the try still fits before `deadlineMs`. If the channel is no longer in front after a loop of the flow, `compareBuilds` throws `channel_exited`: a channel that crashed uses less memory and CPU, and would compare as better. The flow should end where it began, so it can loop, and never outside the channel. Expect about 2 minutes per build and repeat on a Cloud Device. A warm-up that shows no scene after relaunching for `warmUpMs` throws `scene_timeout`, and one whose launch step keeps failing (3 tries) throws `flow_failed`; the build-and-repeat retry below doesn't apply to either, and one that would leave less than one repeat of both builds (2 × `typicalTryMs()`) before `deadlineMs` is cut short with `out_of_time`. A build and repeat whose launch stalls (no scene, or a scene too late for the profile) is installed and tried once more, if `deadlineMs` leaves room: a Cloud Device sometimes stalls a launch. `compareBuilds` throws `channel_exited` (the profile stream ended early while the flow ran: a crash; not retried), `ecp_forbidden` (ECP refused the scene query: Network access isn't Permissive; not retried), `flow_failed` (its capture is aborted, not waited out), `scene_timeout` (with the last ECP error) or `profile_too_short` (twice in a row), `out_of_time` (the next build and repeat would pass `deadlineMs`, judged by the longest one so far; before a retry, by an estimate of a whole one); device and capture errors pass through. `onRepeat` gets each build and repeat as it ends, so a failure later keeps what was measured. `channelVariants(zip, limits?)` gives the two installs on their own; it refuses a zip over 64 MiB, over 256 MiB unzipped, over 10000 entries, with an entry that doesn't match its CRC-32, with an entry name that isn't UTF-8, or with two entries that would get the same name. Each `limits` field left out keeps its default. File names stay as they were in your zip.

## Metrics from a profile

```js
import { readFileSync } from 'node:fs';
import { bsprofMetrics } from 'roku-perf-runner';

bsprofMetrics(readFileSync('out/smoke.bsprof'));
// { bsprof_cpu_us: 70924, bsprof_calls: 6, bsprof_alloc_bytes: 148448, bsprof_alloc_count: 1432, bsprof_retained_bytes: 110208 }
```

The totals of a `.bsprof` from roku-perf's `captureBsprof`: CPU time in µs, calls, and memory. `bsprof_retained_bytes` is allocations minus frees, so it can be negative. A file that is not a complete profile gives `{}`: it was cut short, never closed by the device, or has parse errors. `compare` then lists its metrics as `missing`. To compare builds, collect one `bsprofMetrics` result per repeat into arrays per metric.

## Metrics from a Resource Monitor session

```js
import { readFileSync } from 'node:fs';
import { rrmMetrics, HIGHER_IS_BETTER } from 'roku-perf-runner';

rrmMetrics(readFileSync('out/smoke-rrm.json'));
// { rrm_memory_used_bytes_median: 49057792, rrm_memory_used_bytes_peak: 54018048, rrm_cpu_pct_peak: 4.5,
//   rrm_texture_bytes_peak: 19869696, rrm_nodes_peak: 3, rrm_fps_median: 10.15, rrm_rendezvous_count_mean: 0.016, … }
```

Reads the session file from roku-perf's `captureResourceMonitor`. Each panel gives its median, its peak, or its mean per sample (so it doesn't grow with a longer window):

| Metric | Panel | Unit |
|---|---|---|
| `rrm_memory_used_bytes_median`, `_peak` | memory, `used` | bytes |
| `rrm_memory_anon_bytes_peak` | memory, `anon` | bytes |
| `rrm_cpu_pct_median`, `_peak` | cpu, `total` | % |
| `rrm_texture_bytes_peak` | graphics_memory, `texture` | bytes |
| `rrm_nodes_peak`, `rrm_nodes_bytes_peak` | scenegraph_nodes | nodes, bytes |
| `rrm_fps_median` | frame_rate | frames/s |
| `rrm_registry_bytes_peak` | registry_usage | bytes |
| `rrm_rendezvous_count_mean`, `rrm_rendezvous_time_mean` | sgrendezvous, per sample | count, as reported |
| `rrm_bs_objects_peak`, `rrm_bs_objects_bytes_peak` | object_byte_count, all groups | objects, bytes |

Samples with no value are left out, and so are frame-rate samples of 0 (a still screen renders no frames). A session that never rendered a frame gives `rrm_fps_median: 0`. A panel that is missing, or holds a sample or value of the wrong type, gives no metrics, so `compare` lists them as `missing`. Pass `HIGHER_IS_BETTER` to `compare` as `higherIsBetter`.

Headless Resource Monitor saves its file on a 60 s timer, so a session holds about 60 s of samples whatever `seconds` asks for. To use only the samples taken while your flow ran, pass a window in epoch milliseconds (both ends inclusive). `rrmPanelCounts` says how many samples each panel had in it:

```js
const window = { fromMs: flowStart, toMs: flowEnd };
rrmMetrics(file, window);
rrmPanelCounts(file, window); // { memory: 13, cpu: 13, frame_rate: 1, … }
```

A channel built with the profiler on (`bsprof_data_dest=network`) can take about 60 s to show its scene when no profiler client connects. Capture Resource Monitor sessions on a build without the profiler keys. A metric that is 0 in the base build (often rendezvous) gives `deltaPct` ±`Infinity` against any other head value.

## Compare

```js
import { compare } from 'roku-perf-runner';

const { rows, missing } = compare(
  { launch_ms: [1000, 1100, 1050], fps: [58, 60, 59] }, // base build: samples per metric
  { launch_ms: [1300, 1250, 1280], fps: [59, 60, 59] }, // head build
  { thresholdPct: 5, higherIsBetter: ['fps'] },
);
// rows: [{ metric: 'fps', base: 59, head: 59, deltaPct: 0, verdict: 'same' },
//        { metric: 'launch_ms', base: 1050, head: 1280, deltaPct: 21.90…, verdict: 'worse' }]
```

Each metric's median is compared. A change within `thresholdPct` (inclusive) is `same`. Smaller is better unless the metric is in `higherIsBetter`. Metrics only one build has are listed in `missing`. A zero base gives `deltaPct` ±`Infinity`, which `JSON.stringify` writes as `null`.

## Report

```js
import { buildReport, reportMarkdown } from 'roku-perf-runner';

const report = buildReport({
  base: [{ metrics: rrmMetrics(a1, w1), panelCounts: rrmPanelCounts(a1, w1) } /* , one per repeat */],
  head: [{ metrics: rrmMetrics(b1, w2), panelCounts: rrmPanelCounts(b1, w2) }],
  thresholdPct: 5,
  rceMinutes: 6.5, // optional, shown in the report
  expected: ['bsprof_cpu_us'], // optional: metrics that must be there
});
report.ok; // false when any metric is worse or missing
reportMarkdown(report); // **FAIL**: 1 worse, 0 missing (threshold 5 %, …), then a table
```

A metric is compared only if every repeat of both builds has it. A Resource Monitor panel in play (counted, or one of its metrics given) owes all its metrics, and needs samples in the window in every repeat; a repeat with no `panelCounts`, or no count for that panel, counts 0. Anything else is `missing`, even when both builds lack it: a gate can't vouch for a build it could not measure. `ok` is false when any metric is worse or missing, or when nothing was compared. Metric names must match `[A-Za-z0-9_.-]`, up to 64 characters. `RRM_PANEL_METRICS` lists each panel's metrics; panel keys in `panelCounts` must be its keys. Frame rate counts higher as better. The Markdown lists worse rows first, then the missing metrics, the panel counts and the RCE minutes.

`reportOnly` maps metrics to a one-line reason: they are shown in their own table with the change but no verdict, and never fail the report, though a missing one still does. `compareBuilds` passes `RCE_REPORT_ONLY` and the flow's start times by default. Start times have no noise band yet: polling, ads and the network move them. Your own `reportOnly` replaces both, so list a start time in it to keep it ungated. The CLI's `--report-only a,b` adds to the defaults instead. Use it for metrics that vary more than the threshold between repeats of one build (compare them in `repeats.jsonl`): in the first consumer's runs, median and peak CPU, frame rate, rendezvous, BrightScript object, peak memory and peak anonymous memory metrics did, while profiler totals, median memory and node counts stayed within it in most repeats. As for texture, `rrm_texture_bytes_peak` grows about 2.2 MB with every repeat on a Cloud Device, whatever the build (live A/A run 47381168013). Pass `reportOnly: {}` to gate it again, for example on a LAN Roku.

## Live runs

`npm run live` starts one billed RCE Run (at most 15 min). It sideloads `test/fixtures/channel` with the profiler on, and runs a short flow while capturing a 15 s profile. Then it starts the channel again and captures a Resource Monitor session with every panel (about 60 s, see above). It checks that the session flushed, every panel has samples, and `bsprofMetrics` and `rrmMetrics` give the metrics the fixture channel should.

`npm run live:compare -- aa` (or `ab`) starts one Run capped at 25 min and runs `compareBuilds` with 3 repeats: the fixture against itself (`aa`: every gated metric must be `same`, and the scene must be up in every repeat), or against a copy that does 100 times the work per key press (`ab`: `bsprof_cpu_us` must be `worse`). It writes `out/report.json` and `out/report.md`.

Both always stop the Run they started (`runOnRce`; `live:compare` goes through the CLI). Resource Monitor must be installed at `/opt/roku-resource-monitor` on Linux (`live.yml` installs a pinned 5.1.0). They need `RCE_TOKEN`, `RCE_DEV_PASSWORD`, `RCE_DEVICE` and `RCE_SNAPSHOT`. The Snapshot needs Network access set to Permissive (ECP answers 403 in Limited mode) and developer mode on.

In GitHub they run only by hand: the `Live smoke (RCE)` workflow from the Actions tab (input `mode`: `smoke`, `aa` or `ab`), or the `run-live` label on a PR (the smoke). They use the `RCE_TOKEN` and `RCE_DEV_PASSWORD` secrets and the `RCE_DEVICE` and `RCE_SNAPSHOT` variables.

## License

MIT
