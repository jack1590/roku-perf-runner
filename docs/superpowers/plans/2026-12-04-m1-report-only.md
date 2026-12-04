# M1 1c-iii: report-only metrics

Roadmap: M1 step 1c-iii (#6), from the PO's verdict on #5.

On a Cloud Device, `rrm_texture_bytes_peak` grows 2,211,840 bytes (about 2.2 MB) with every build and repeat in run order, whatever the build (live A/A run 47381168013). It measures the device's history, so the A/A can't show it `same`.

## Steps (test-first, no Run)

1. `buildReport({ ..., reportOnly })`: a map of metric to a one-line reason. Those metrics go to `report.reportOnly` with base, head, Δ % and the reason, never a verdict; they don't affect `ok`. They are still owed: a missing one is `missing` and fails.
2. `reportMarkdown`: a separate "Report only, not gated" table.
3. `RCE_REPORT_ONLY` (texture) is `compareBuilds`' default; `reportOnly: {}` gates every metric again.
4. Proof: a unit test replays the 6 repeats of live A/A run 47381168013 (`test/fixtures/aa-repeats.json`): with `RCE_REPORT_ONLY` the report passes and every gated metric is `same`.
5. `live-compare.mjs aa` already checks only gated rows (`report.rows`).
