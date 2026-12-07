# M2 step: one gateway error does not end a comparison

The first consumer's first comparison (2026-12-07) ended before it measured anything: right after the warm-up, the installer answered `503 … connection termination` while the next build was installed. `compareBuilds` gave up on the first one.

1. **Retry an install:** delete and install are tried up to 4 times, 5 s apart, when the device can't be reached: status 502, 503 or 504, or roku-rce's `network` code. Both can be repeated safely. Anything else (a wrong password, a package the device refuses) still fails at once.
2. Each retry is logged, so a run that needed one says so.

Not in this step: why the installer dropped the connection. If it happens on every install of a channel, the retries run out and the error passes through as before.

Tests (no Run): a 503 on the install and on the delete, an error that is not retried, and a device that never comes back.
