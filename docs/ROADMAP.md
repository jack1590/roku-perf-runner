# Roadmap

The product we're building, and the order we build it in. The PO owns this file and revises it through `po/roadmap-*` PRs.

## The product

Roku channel teams, and the CI jobs working for them, need to know if a new build is faster or slower than the last one before it ships. Today that means a person with a Roku, BSProfiler and Resource Monitor clicking through the same screens twice and eyeballing the numbers. roku-perf-runner does it unattended on Roku Cloud Emulator (RCE):
- start a Cloud Device from a known Snapshot;
- install build A, run scripted flows (ECP keys plus waits on ECP state), capture profiler and Resource Monitor data, then do the same for build B;
- compare the medians and say, per metric, better, same or worse.

It builds on [roku-rce](https://github.com/jack1590/roku-rce) (Cloud Device runs, ECP, sideload) and [roku-perf](https://github.com/jack1590/roku-perf) (profiler and Resource Monitor capture). It beats the manual way when a comparison runs from one CI step, always stops the Cloud Device it started, and gives the same verdict on the same builds.

The first user is a Roku channel team: a perf job after each release candidate compares it with the previous one.

## How quality is measured

- **Runs finish and clean up:** the live smoke run completes its flows and captures, and the Cloud Device is `shutdown` afterwards, also when a step fails.
- **Captures are complete:** a profiler capture ends with `endedBy: 'device'`; a Resource Monitor session has `flushed: true`.
- **Captures cover the flow:** a metric only counts if its samples were taken while the flow ran. The report lists every Resource Monitor panel with its sample count inside the flow window, for each build. A panel with none is marked `missing` there and not compared, even when both builds lack it. Resource Monitor reports 0, not nothing, for nodes, textures and rendezvous before the channel's scene exists, so a sample count alone does not prove the scene was up: the window starts once the flow has seen the scene.
- **Verdicts are stable:** comparing a build with itself (A/A) reports every gated metric as `same`. A metric that measures the device's history instead of the build is report-only: the report shows it, says why, and never calls it `worse`; it is still owed, so a missing one fails. The noise band per metric comes from CI runs, never from a local run.
- **Cost stays bounded:** every Run has a `maxRuntime` cap: 15 min for the live smoke, 25 min for a live comparison. Each uses one Run.

## Milestones

### M0 — Bootstrap
- **Goal:** the library, its tests and CI exist; flows run on a real Cloud Device.
- **Done when:** CI is green on `main`, and the manual live smoke run starts a Cloud Device from a Snapshot, installs a fixture channel, runs a flow, captures a complete profile, and stops the device.
- **Steps:** 0a flow runner and median compare with unit tests; 0b live smoke workflow (manual).

### M1 — Compare two builds
- **Goal:** one call compares build A and build B and writes a report.
- **Done when:** an A/A run on CI gives `same` for every gated metric (on RCE, `rrm_texture_bytes_peak` is report-only, see 1c-iii), and an A/B run with a known slowdown flags it. The report states the RCE minutes the comparison used, and an A/B comparison with the default repeats fits in one Run's `maxRuntime`. The A/A report shows a non-zero in-window sample count for every Resource Monitor panel, and non-zero `rrm_nodes_peak` and `rrm_texture_bytes_peak` in every repeat.
- **Steps:** 1a metrics from `.bsprof` (bsprof-cli) and Resource Monitor sessions; 1b Resource Monitor capture on Linux CI (roku-perf 0.3.0); 1c-i flow-window metrics, panel counts and a fail-closed report (PR #3); 1c-ii `compareBuilds()` with N repeats, JSON + Markdown report, thresholds and exit code. The caller passes one package per build; the runner profiles it with the profiler keys and captures Resource Monitor without them (a build with `bsprof_data_dest=network` and no profiler client showed no scene for 61 s). The flow loops for the whole Resource Monitor session, and every repeat that captured Resource Monitor passes `rrmPanelCounts` to the report (PR #5); 1c-iii report-only metrics: on RCE, `rrm_texture_bytes_peak` grows 2,211,840 bytes (about 2.2 MB) with every build and repeat in run order, whatever the build (A/A run 47381168013), so `compareBuilds` makes it report-only by default and a caller can change the list; proved by replaying that A/A's repeats, no new Run (PR #7); 1c-iv the must-fix items of the Fable review of #5: `channelVariants` keeps its unzipped cap against stored entries and a partial `limits`, and refuses an entry whose CRC-32 does not match its header; the retry's `out_of_time` check uses a full build-repeat as its estimate; `scripts/rce-run.mjs` stops the Run on an uncaught exception or unhandled rejection; unit tests only, no Run (PR #9); 1c-v the installs keep every entry name of the caller's zip: a non-ASCII name without the UTF-8 flag is written back with the same bytes when they are valid UTF-8, and refused otherwise (today the rezip renames it, so the build measured is not the caller's); unit test, no Run (PR #11); 1d CLI for CI steps, which also stops its Run on an uncaught exception or unhandled rejection, with a unit test of that stop against a fake device client (PR #12). 1e warm-up before measuring: the first launch after a Cloud Device boots sometimes runs no BrightScript (live runs 47384032816, 47385734270, 47409287084), so `compareBuilds` launches the base build without the profiler first, and relaunches it after Home when no scene shows within `sceneTimeoutMs`, until `warmUpMs` (PR #14). Before 0.2.0, one live A/A through the CLI (the `live` workflow, mode `aa`, on main) must pass: no A/A has passed end to end yet (`same` for every gated metric is proven only by replaying run 47381168013), and no Run has used the code since #5 (#9 and #11 change the zip that is installed; the CLI and `runOnRce` are new). It costs one Run and needs the owner's yes. 0.2.0 is released after that run passes.

### M2 — First consumer
- **Goal:** a channel team's release workflow runs a comparison after each release candidate and posts the summary.
- **Steps:** 2a before the first consumer, failures name their cause and waste no billed time (Fable review of #5, items 3, 6 and 7c): a channel that exits during the profile throws `channel_exited` and is not retried; a `scene_timeout` carries the last ECP error, and `ecp_forbidden` stops at once and is not retried; a failed flow aborts its capture; unit tests only, no Run (PR #16). 2b release 0.2.1 right after 2a merges, before the first consumer's workflow goes live, so that workflow starts on a version that names its failures; no Run is needed for the release (2a changes only failure paths, not verdicts). 2c the first consumer's release workflow runs `roku-perf-runner compare` on each release candidate and posts the summary. 2d flows can start playback: the `play` step sends a deep link to the running channel, waits until content moves (a splash video or an error screen does not count) and times it; `compareBuilds` shows start times as report-only; unit tests only, no Run (PR #19). 2e release 0.3.0 right after 2d merges, before its code has run on a Cloud Device: the consumer installs from npm, flows without a `play` step keep their verdicts (only a profile that ends under a polling step fails sooner), and a `play` step that fails ends in exit 2, not a pass. Its release notes say that it has not run there yet. 2f live proof of 0.3.0: the first consumer's VOD and live comparisons finish with a start time in every repeat. Until an A/A of a playback flow gives `same` for every gated metric, that flow's verdict is advisory and must not block a release: streaming may move CPU and memory more than browsing does. Each comparison or A/A costs one Run per flow and needs the owner's yes.

## Later

- **LAN devices:** a `Device` for a Roku on the local network (ECP plus the dev password), so teams without RCE can run the same flows and comparison.
- **Device pool:** run builds or repeats on several Cloud Devices in parallel.
- **Noise gate:** per-metric noise bands learned from A/A runs. Start times stay report-only until they have one. With an odd number of repeats, ABBA does not cancel a linear drift in the medians.
- **Texture on RCE:** find out if rebooting between builds, or a LAN device, stops `rrm_texture_bytes_peak` drifting; if so, gate it again there.

## Parked
