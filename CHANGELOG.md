# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/) (0.x until v1.0.0).

## [Unreleased]

## [0.4.0] - 2026-12-07

The first consumer's VOD, live and browse flows gave complete reports on a Cloud Device with a pre-release of this version. Added after that run, with unit tests only: `--report-only`, the check that the channel is still in front after each loop, the room an install retry needs before the deadline, and the warm-up install without Instant Resume. Treat playback verdicts as advisory until an A/A of your flow gives `same` for every gated metric.

### Added
- CLI option `--report-only metric,metric`: shows these metrics without a verdict, next to the default ones. On a Cloud Device, several Resource Monitor metrics of a large channel vary far more than 5 % between repeats of one build.
- The `open` flow step: sends a deep link to the running channel and goes on, to open a page or to leave one that keeps playing after Back.
- `profileSeconds: 0` (`--profile-seconds 0`) skips the profiler, for a flow it slows too much, such as starting playback on a large channel. The report then owes no profiler metrics.

### Changed
- `RepeatRecord.bsprofPath` is optional: it is undefined when the profiler is skipped. Strict TypeScript callers that pass it on must handle that.
- The profile install collects no line data: the totals don't use it. Don't compare profiler totals with ones from 0.3.0: without line data, the channel runs faster.
- A flow that ends outside the channel, such as one that presses Home or exits it, now throws `channel_exited`.

### Fixed
- A channel that exits while Resource Monitor runs now throws `channel_exited`. A flow without a polling step never noticed it, and the build could pass.
- The warm-up relaunches a channel with Instant Resume from scratch: its install leaves `sdk_instant_resume` out, so Home closes it.
- Profiles of a channel with Instant Resume gave no metrics: Home suspended the channel, so the profile never closed. The profile install now leaves `sdk_instant_resume` out.
- `compareBuilds` tries an install up to 4 times when the device can't be reached (502, 503, 504 or a network error), `installRetryMs` apart (default 5 s). One 503 from the installer used to end the comparison.

## [0.3.0] - 2026-12-07

The `play` step has not run on a Cloud Device yet: only its unit tests and a probe with the same deep links have. Treat playback verdicts as advisory until an A/A of your flow gives `same` for every gated metric.

### Added
- The `play` flow step: sends a deep link to the running channel and waits until content plays (live, or longer than `minDurationMs`, default 10 s; not a splash video or an error screen). With `metric`, `runFlow` returns its start time, and `compareBuilds` compares it (the median of the loops on the install without the profiler), report-only by default. Also `contentPosition` and `playerSettled`.
- `runFlow` option `signal`: stops a step that polls.

### Changed
- `FlowResult` has a new field, `metrics`. Code that builds a `FlowResult` itself must add it.
- `compareBuilds` stops a polling step when the profile ends under it, and says so: `channel_exited`, `profile_too_short` (tried once more) or `flow_failed`, instead of waiting out the step's own timeout.

## [0.2.1] - 2026-12-04

### Added
- `RunnerError` codes `channel_exited` and `ecp_forbidden`.

### Changed
- `compareBuilds` failures name their cause and waste no billed time: a channel that exits during the profile throws `channel_exited` (not retried); ECP refusing the scene query throws `ecp_forbidden` at once (not retried); a `scene_timeout` carries the last ECP error; a failed flow aborts its capture instead of waiting it out.

## [0.2.0] - 2026-12-04

### Added
- `compareBuilds` warms the device up before measuring: it launches the base build without the profiler and relaunches it until a scene shows (`warmUpMs`, default 4 min); a Cloud Device just booted sometimes ran no BrightScript on its first launches. A warm-up cut short by `deadlineMs` throws `out_of_time`; one whose launch step fails 3 times throws `flow_failed`. A `scene_timeout` now says what ECP last reported. `typicalTryMs()` and `warmUpAllowanceMs()` estimate a build and repeat and the warm-up, for sizing a Run; the CLI's smallest Run is about 13 min with the defaults.
- The `roku-perf-runner compare` CLI for CI steps: one Cloud Device Run, `compareBuilds`, the report files and the job summary; exit codes 0 pass, 1 fail, 2 could not compare, 130/143 cancelled. Also exported as `cliMain` and `CLI_USAGE`.
- `runOnRce`: one Cloud Device Run that is always stopped, also on SIGINT/SIGTERM (exits 130/143), an uncaught exception or an unhandled rejection (exits `errorExitCode`, default 1). `roku-rce` is a runtime dependency now.
- `RunnerError` codes `flow_failed`, `scene_timeout`, `profile_too_short` and `out_of_time`. `errorText` puts an error's message on one line for logs.
- `reportOnly` in `buildReport` and `compareBuilds`: metrics shown with their change and a reason but no verdict; still owed. `compareBuilds` defaults to `RCE_REPORT_ONLY` (texture, which grows about 2.2 MB with every repeat on a Cloud Device).
- `compareBuilds`: compares two channel zips on one device over N repeats (ABBA): a profile of the flow on a profiler install, and a Resource Monitor session with the flow looping on an install without the profiler, then the report. Options `deadlineMs` and `onRepeat` keep a long comparison within a Run's cap and keep what it measured. Each install first deletes the old dev channel when the device can, and a build and repeat whose launch stalls is tried once more. Also `channelVariants` (caps set by `ZipLimits`: zip size, unzipped size, entries) and `sceneRootCount`.
- `npm run live:compare -- aa|ab` and the `mode` input of the live workflow: an A/A and an A/B comparison on a Cloud Device.
- `rrmMetrics(buf, window)` and `rrmPanelCounts`: Resource Monitor metrics from the samples taken while the flow ran, and each panel's sample count in that window. `RRM_PANEL_METRICS` lists the metrics of each panel.
- `buildReport` and `reportMarkdown`: compare the repeats of two builds; a metric that is worse, missing from any repeat or panel window, or `expected` and absent fails the report, and so does a report that compared nothing.
- `bsprofMetrics` and `rrmMetrics`: `compare()` samples from a `.bsprof` (CPU, calls, memory totals) and from a Resource Monitor session (median, peak or mean per sample per panel; a broken panel gives no metrics), plus `HIGHER_IS_BETTER` (frame rate).
- The live smoke also captures a Resource Monitor session on Linux (roku-perf 0.3.1) and fails if either reader gives fewer metrics than the fixture channel should.

### Fixed
- `channelVariants` refuses two entries that would get the same name; such a zip used to install with one of them silently lost. Error messages escape control characters in names.
- `channelVariants` keeps entry names: a UTF-8 name without the zip's UTF-8 flag (as `zip` writes on Unix) was renamed in the installed channel (`café.png` became `cafÃ©.png`). A name that isn't UTF-8 at all is now refused.
- `channelVariants`: the unzipped-size cap counts each entry's larger size (a stored entry could slip past it), entries are capped at 10000, an entry whose content doesn't match its header's CRC-32 is refused (fflate would cut it short; names are read as fflate reads them, and zip64 zips work), a partial `limits` keeps the other defaults, and manifest bytes that aren't UTF-8 survive.
- `compareBuilds`: before retrying a stalled launch, the deadline check assumes a whole build and repeat; the longest build and repeat counts only tries that worked.
- Live scripts stop their Run on an uncaught exception or an unhandled rejection.
- `rrmMetrics`: an object sample with no `groups` is idle; it no longer drops the whole object panel.

### Changed
- Needs Node.js 22.2 or later (`zlib.crc32`).
- `roku-perf` is a runtime dependency now (`compareBuilds` calls its captures), and `fflate` is new (rewrites the manifest inside a channel zip).
- `compare` takes `higherIsBetter` as a `readonly string[]`.

## [0.1.1] - 2026-12-03

### Fixed
- The 0.1.0 package on npm had no compiled code (`dist/` was missing), so it could not be imported. 0.1.1 has the same code as 0.1.0.

## [0.1.0] - 2026-12-03

### Added
- `runFlow`: runs a flow (channel launch, ECP keys, fixed waits, waits until the active app or the media player state matches) on any `Device`, such as a roku-rce `RceInstance`, and times each step. `callTimeoutMs` bounds each key press and launch.
- `validateFlow`: checks a flow read from JSON before anything is sent. Keys, channel ids and delays are limited, so a flow file can't reach other ECP paths or poll without a gap.
- `RunnerError` with codes `bad_flow` and `bad_input`; device and RCE errors pass through unchanged.
- `activeAppId` and `mediaState`: read the ECP `query/active-app` and `query/media-player` answers; garbage gives `undefined`.
- `median` and `compare`: per-metric medians of two builds and a `better` / `same` / `worse` verdict against a threshold.
- Manual live smoke workflow: one RCE Run from a Snapshot, a fixture channel, a flow, a profiler capture, and the device always stopped.
