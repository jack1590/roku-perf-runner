# M0 bootstrap: flow runner, compare, live smoke on RCE

## Why

A Roku channel team wants a perf comparison after each release candidate: run the same flows on the new and the previous build on an RCE Cloud Device, capture profiler and Resource Monitor data, and flag regressions. The capture part exists (roku-perf); device control exists (roku-rce). What's missing is a flow runner, the comparison, and proof that it all works on a real Cloud Device from CI.

A proof of concept on 2026-12-03 set up the Cloud Device and its Snapshot:
- Snapshot `perf-ready` on device `perf-poc-1` (Player, fw 16.1.4): activated, Network access = Permissive (ECP keypress answers 200; in the default Limited mode it answers 403), dev mode on with the dev web password.

## Steps (test-first)

1. **`ecp.ts`:** `activeAppId(xml)` and `mediaState(xml)` read `query/active-app` and `query/media-player` answers. Tests: real answers, garbage, truncated XML, a huge input (bounded regex, no backtracking blow-up).
2. **`flow.ts`:** `Flow` = `{ name, steps }`; a step is one of:
   - `{ launch: id }`: ECP `launch/<id>` (POST);
   - `{ press: key, times?, gapMs? }`: ECP keypress, `times` 1..50;
   - `{ wait: ms }`;
   - `{ until: { activeApp } | { mediaState }, timeoutMs?, everyMs? }`: poll ECP until it matches; the step fails with a `timeout after …` message.
   `validateFlow(x)` checks a flow from JSON (limited keys, ids and delays; `bad_flow`). `runFlow(device, flow, { now?, sleep?, callTimeoutMs? })` returns `{ name, ok, ms, steps: [{ step, ms, error? }] }`, stopping at the first failed step. `Device` = `{ keypress(key), ecp(path, method?) }`, which a roku-rce `RceInstance` satisfies. Tests use a fake device and a fake clock: key order, timeout, a probe that throws or never answers, a key press that never answers, validation of bad steps.
3. **`stats.ts`:** `median(xs)`; `compare(base, head, { thresholdPct, higherIsBetter? })` per metric name → `{ metric, base, head, deltaPct, verdict }`. Tests: odd/even counts, empty input (error), zero base, verdict boundaries.
4. **CI:** `ci.yml` (changes filter, build, lint, test on ubuntu, CHANGELOG check).
5. **Live smoke:** `scripts/live-smoke.mjs` and the manual `live.yml`:
   - find the device and the Snapshot by name, start it with the Snapshot's firmware and `maxRuntime` 900 s;
   - zip `test/fixtures/channel` with roku-perf's `withBsprof` manifest, install it;
   - flow: launch `dev` and `until activeApp dev`; then, while a 15 s profile is captured, press Down 3 times;
   - capture a 15 s profile (`captureBsprof`), check `endedBy: 'device'`;
   - in `finally`, stop only the Run this client started (`stopStartedRuns`) and wait for `shutdown`; SIGINT/SIGTERM (a cancelled job) stops it too.

## Out of scope

Resource Monitor in the live smoke: it needs roku-perf's Linux support (roku-perf PR "Resource Monitor on Linux", then 0.3.0). Metrics extraction, `compareBuilds()`, reports and the CLI are M1.
