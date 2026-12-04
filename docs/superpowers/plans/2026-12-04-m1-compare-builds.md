# M1 1c-ii: compareBuilds

Roadmap: M1 step 1c-ii and its Done when. Follows 1c-i (#3) and the PO's conditions on #3 and in #4.

## What it does

`compareBuilds({ device, target, base, head, flow, outDir, ... })` returns `{ report, repeats }`:

- The caller passes one channel zip per build. The runner makes two variants of each by rewriting `manifest` inside the zip: one with the profiler keys (roku-perf `withBsprof`), one with every `bsprof_*` line removed.
- Repeats alternate the build order (ABBA), so slow drift on the device hits both builds alike.
- Each repeat of each build:
  1. **Profile:** install the profiler variant, launch, start the profile capture (retry while the stream answers HTTP 503, up to 10 s), wait until ECP shows the scene up, run the flow once. The flow must end before the capture does (default 30 s): a flow that alone is longer throws `bad_input`; a scene too late throws `profile_too_short`. Profiler totals cover the whole capture.
  2. **Resource Monitor:** install the plain variant, launch, wait until the scene is up, start the capture, and loop the flow until the capture ends. The window runs from the first loop start to the moment the capture ended.
  3. Metrics: `bsprofMetrics` + `rrmMetrics(file, window)`, and `rrmPanelCounts(file, window)`.
- **Scene up:** ECP `query/sgnodes/roots` reports a `node-count` above 0. Timeout 90 s by default. A build and repeat that stalls (`scene_timeout` or `profile_too_short`) is installed and tried once more if the deadline leaves room (live A/B run 47384032816: the first launch ran no BrightScript in 40 s).
- The report gets `expected` = every `bsprof_*` metric, so a broken profile fails closed; every Resource Monitor panel is counted, so every `rrm_*` metric is owed.
- `rceStartedAtMs`, when given, turns into `rceMinutes` in the report.
- Capture files go to `outDir/<build>-<repeat>.bsprof` and `.rrm.json`. `onRepeat` hands each over as it ends; `deadlineMs` throws `out_of_time` before a build and repeat that would overrun it, judged by the longest one so far. A session that did not flush counts no panel.

## Dependencies

- `fflate` (MIT, no dependencies): read and rewrite the zip. Writing a zip reader and writer here would be far more than a few lines.
- `roku-perf` moves from dev to runtime dependencies: `compareBuilds` calls its captures.

## Tests (test-first, no device)

Fake device (records installs and launches, answers `active-app` and `sgnodes/roots`) and fake captures that copy the real fixtures:
- zip variants: the profiler variant has the keys once; the plain one has none, also when the input zip had them; other files are unchanged; a zip with no `manifest` is refused.
- ABBA order and the install sequence per repeat.
- The window passed to the metrics starts at the first loop and ends when the capture ends; the flow loops until then.
- The report: A/A passes; a capture with no file, or a scene that never comes up, fails or throws as documented.
- Bad options are refused (repeats outside 1 to 10, a flow that fails validation).

## Live proof (2 of the 4 remaining approved M1 Runs)

`scripts/live-compare.mjs`, run by the `live` workflow with an input `mode: aa | ab`:
- A/A: the fixture against itself, 3 repeats. Every metric `same`; every panel non-zero in every repeat; `rrm_nodes_peak` and `rrm_texture_bytes_peak` above 0 in every repeat; RCE minutes in the report; fits `maxRuntime`.
- A/B: the head build's per-key work raised 100 times. `bsprof_cpu_us` must come out `worse`.
- If CPU peak or frame rate don't hold within 5 % in the A/A, bring it back to the PO. Don't widen the threshold.

## Out of scope

The CLI (1d), and the release (0.2.0 when M1 is done).
