# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/) (0.x until v1.0.0).

## [Unreleased]

### Added
- `bsprofMetrics`: CPU time, calls and memory totals from a `.bsprof`, as `compare()` input. A file that is not a complete profile gives `{}`.
- `rrmMetrics`: median, peak or total per panel of a Resource Monitor session (memory, CPU, texture memory, nodes, frame rate, registry, rendezvous, BrightScript objects). A broken panel gives no metrics; the others stay. Frame rate leaves out samples of 0.
- The live smoke fails when `bsprofMetrics` or `rrmMetrics` gives fewer metrics than the fixture channel should.

- `HIGHER_IS_BETTER`: the metrics where bigger is better (frame rate), for `compare()`.
- The live smoke also captures a Resource Monitor session with every panel on Linux (roku-perf 0.3.1) and checks that it flushed.

### Changed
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
