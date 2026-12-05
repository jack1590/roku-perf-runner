# M2 step: failures name their cause and waste no billed time

Roadmap M2, the step before the first consumer: Fable review of #5, items 3, 6 and 7c (ruled "later PR, before M2").

1. **Item 3, a channel that exits during the profile:** the profile stream ends by itself only when the channel exits. If it ends while the flow still runs and before 90 % of `profileSeconds`, throw `channel_exited` (not retried: a crash would crash again). The profile phase is timed on the real clock.
2. **Item 6, ECP errors in the scene wait:** keep the last ECP error. A `scene_timeout` names it. `ecp_forbidden` (roku-rce: ECP answered 403, Network access not Permissive) throws `ecp_forbidden` at once, not retried.
3. **Item 7c, a failed flow aborts its capture:** each capture gets an `AbortController` (roku-perf's `signal`); a failed flow aborts it instead of waiting out up to `profileSeconds` + 15 s or the Resource Monitor session.

Tests (no Run): a channel exit during the flow (one try), `ecp_forbidden` at once, a timeout naming the last error, and both captures aborted. The late-scene tests now use a device whose scene is late after a launch and a capture that runs its full length, as a real one does.
