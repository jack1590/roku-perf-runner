# M2 step: what the first consumer's channel needed

The first comparisons of a real, large channel (2026-12-07) ended without a report. Each cause below was seen on a Cloud Device or a Roku Premiere.

1. **Retry an install:** right after the warm-up, the installer answered `503 … connection termination`, and `compareBuilds` gave up. Delete and install are now tried up to 4 times, 5 s apart (`installRetryMs`), when the device can't be reached: status 502, 503 or 504, or roku-rce's `network` code. Anything else (a wrong password, a refused package) still fails at once, and a retry starts only if the rest of the try fits before `deadlineMs`. Each retry is logged.
2. **Profiles of a channel with Instant Resume:** a profile is complete only once the channel exits, and the capture ends it with Home. With `sdk_instant_resume=1`, Home only suspends the channel, so the file never closed and gave no metrics. The profile install now leaves that key out; the plain install keeps it.
3. **No line data in profiles:** the totals don't use it, and collecting it slows the channel and grows the file.
4. **`profileSeconds: 0` skips the profiler:** it made the channel at least 4 times slower to start playback on a Premiere, also with memory data off or a sample ratio down to 0.001. Such a flow is compared on Resource Monitor metrics and start times only, with one install per build and repeat.
5. **`open` step:** Back does not stop a live channel shown in a guide, and a key sequence through the guide's menus failed in one loop of a live comparison with 0.3.1-rc.1. A deep link to another page stopped it in 0.4 s, 4 times of 4. `open` sends a link like `play`, with the same checks, and waits for nothing.
6. **`--report-only`:** with 0.3.1-rc.2, all three flows gave complete reports (VOD, live, browse), but VOD and live failed on metrics that move far more than 5 % between repeats of one build: peak CPU up to 41 %, BrightScript object bytes up to 149 %, rendezvous time up to 75 %, frame rate up to 23 %. The CLI had no way to show a metric without a verdict. A name the comparison won't have is refused before the Run.
7. **A crash without the profiler** (whole-branch review): only the profile phase noticed a channel that exits. With `profileSeconds: 0`, keys, waits and links also succeed on the Home screen, and a crashed build uses less of everything, so it could pass. After each loop, the channel must still be the active app, or `channel_exited` is thrown.

Tests (no Run): retries of an install and a delete, errors that are not retried, a device that never comes back and the deadline; the manifest of both installs; a comparison without the profiler; the `open` step and bad ones; `--report-only` with good and bad names.

Live proof: the first consumer's comparison with 0.3.1-rc.2 gave a complete report for each flow. Replaying its repeats with the noisy metrics report-only gives a pass for each, and a 10 % rise in median memory still fails.
