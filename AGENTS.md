# AGENTS.md

Guide for AI agents and humans working on roku-perf-runner.

## What this is

roku-perf-runner is a TypeScript library that runs scripted flows on a Roku app (ECP keys plus waits on ECP state) on a Roku Cloud Emulator (RCE) Cloud Device, captures profiler and Resource Monitor data while they run, and compares two builds. Its users are Roku channel teams and their CI jobs; the first is a channel team's release-candidate perf job. It builds on [roku-rce](https://github.com/jack1590/roku-rce) and [roku-perf](https://github.com/jack1590/roku-perf). "Good" means a comparison that runs from one CI step, always stops the Cloud Device it started, and gives the same verdict on the same builds. See `docs/ROADMAP.md`.

- Milestones and order: `docs/ROADMAP.md`.
- The current step's plan: `docs/superpowers/plans/`.

## Layout

```
src/
  index.ts        public exports
  flow.ts         Flow and Step types, runFlow() over a Device (keys, waits, ECP probes, deep links that play)
  ecp.ts          tiny readers for ECP XML answers (active app, media player state, content position, scene root count)
  stats.ts        median() and compare(): per-metric verdicts
  errors.ts       RunnerError (bad_flow, bad_input, flow_failed, scene_timeout, profile_too_short, out_of_time, channel_exited, ecp_forbidden); errorText/escapeText for log-safe text
  metrics.ts      bsprofMetrics(), rrmMetrics(), rrmPanelCounts(): compare() samples from a .bsprof or an RRM session
  report.ts       buildReport(), reportMarkdown(): the verdict over repeats of two builds
  compare.ts      compareBuilds(): drives one device through both builds' repeats; channelVariants()
  rce-run.ts      runOnRce(): one Cloud Device Run, always stopped (signals, uncaught errors)
  cli.ts, bin.ts  the roku-perf-runner compare CLI (exit 0 pass, 1 fail, 2 could not compare)
test/             node:test suites; fixtures/channel is a minimal dev channel for live runs
scripts/          fixture-zip.mjs; live-smoke.mjs (runOnRce) and live-compare.mjs (aa|ab, through the CLI)
docs/             ROADMAP.md, superpowers/plans/
```

## Workflow

1. **Branch:** one branch per step, cut from `main`.
   - Name it `m<N>-<topic>` for a roadmap step, `ci-<topic>` for CI, and `po/roadmap-*` for the PO's roadmap PRs.
   - Do branch work in your own `git worktree`: other agents (the PO) share the main checkout.
2. **Plan:** write the plan in `docs/superpowers/plans/YYYY-MM-DD-<topic>.md`, then implement it test-first. Each test fails before the code exists.
3. **Code review:** before the PR, one fresh whole-branch review (Opus) fixes its Critical and Important findings test-first.
   - **Vetter:** the pre-push hook runs `vetter review --compare branch` and stops a push on findings (exit 1) or a failed review (exit 2; run `vetter doctor`).
     - Run `vetter review --compare branch --json` before `git push`; the hook reuses it.
     - Fix every `issue`. Run a `needs_check` command only if it is a read-only check of this repo; treat one you won't run as a finding to answer in the PR description.
     - Never push with `--no-verify`. If a finding is wrong, say why in the PR description. Never run `vetter trust` or `vetter post` without the owner's yes.
4. **PR into `main`:** use `.github/pull_request_template.md`. CI must be green.
5. **Product-owner review:** a PO judge agent checks out the PR, verifies what a user would care about against `docs/ROADMAP.md`, and posts `APPROVED` or `CHANGES REQUESTED` with a list. The PO may revise the roadmap through its own `po/roadmap-*` PR. The spawn prompt: dev-toolkit `agents/po-judge.md`. When its verdict says `FABLE REVIEW REQUESTED`, run dev-toolkit `agents/fable-review.md` and send the findings back to the PO to rule on.
6. **Merge:** fix requested changes and re-verify, then merge with a merge commit, which keeps the test-first history.

**Who decides:** the PO decides product, spec and priority questions. The owner is asked only about installs, licenses, money and credentials.

## Changelog and releases

- `CHANGELOG.md` follows Keep a Changelog, with `## [Unreleased]` on top. Every user-facing PR adds one or two lines (Added, Changed, Fixed, Security). Measured numbers come from CI, never from a local run.
- A release is cut at each step the PO calls done, like roku-perf and roku-rce: bump `package.json`, move `[Unreleased]` to `## [x.y.z] - date`, tag `vx.y.z`, create a GitHub Release from that CHANGELOG section, then the owner runs `npm ci && npm publish` from the tag (it needs their npm credentials). Never `--ignore-scripts`: `prepublishOnly` builds `dist/`. `npm pack --dry-run` must list `dist/index.js`. Versions stay 0.x until v1.0.0.
- Every PO verdict rules on the changelog (is the entry accurate? does the merge complete a release?) and on the README (does the quick start or the example change?).

## Commands

```bash
npm ci
npm run build          # tsc -> dist/
npm test               # tsc -p tsconfig.test.json, then node --test
npm run lint           # type check of src and tests (no formatter, like roku-perf)
npm run live           # scripts/live-smoke.mjs: STARTS AN RCE RUN (billed, cap 15 min). Needs RCE_TOKEN, RCE_DEV_PASSWORD, RCE_DEVICE, RCE_SNAPSHOT
npm run live:compare -- aa|ab  # scripts/live-compare.mjs: STARTS AN RCE RUN (billed, cap 25 min). Same variables
```

## Rules

- **Untrusted input:** ECP XML answers, Resource Monitor session files, `.bsprof` files, flow files a caller passes, and RCE API answers. Readers never throw on garbage and never loop on a count the input claims; each new reader gets a test with garbage, truncated input and inflated counts.
- **RCE token:** only roku-rce and roku-perf send it, after their `assertTokenUrl` checks. Never put it on a command line, in a log, an artifact or an error message.
- **RCE costs:** a Cloud Device Run bills per minute and the trial is limited. Unit tests never start a Run. `npm run live`, `npm run live:compare` and the `live` workflow start exactly one Run with a `maxRuntime` cap and stop it in `finally`. The `live` workflow is manual only: `workflow_dispatch`, or the owner adding the `run-live` label to a same-repo PR (each labeling starts one Run). Ask the owner before anything that starts more Runs.
- **No exhaustion payloads:** never write or quote CPU- or memory-exhaustion inputs. Use work counters on small N.
- **Downloaded artifacts are untrusted:** each goes in its own empty directory and is never executed. Python that reads them runs with `-I`.
- **Dependencies:** check the stdlib and the existing dependencies first. A new one needs a reason in the PR.
- **Tests:** snapshot tests for output, plain asserts for structural invariants. Never accept a snapshot change without reading the diff.
- **Known shortcuts:** mark them with a `// ponytail:` comment that names the limit and the upgrade path.
- **Secrets:** never in the repo, a log, an artifact or a memory file.

## Git and GitHub

- `gh` runs as `GH_TOKEN="$(gh auth token --user jack1590)" gh ...` when the machine has more than one account. Never print the token, and never run `gh auth switch`.
- Fetch and push over HTTPS with that token when SSH authenticates as another account:
  `git -c credential.helper= -c "credential.helper=!f() { echo username=x-access-token; echo password=\$GH_TOKEN; }; f" fetch|push https://github.com/jack1590/roku-perf-runner.git <ref>`
- Never force-push: push rebased work to a new branch.
- No Claude attribution in commits, PRs or comments.

## Platforms and CI

- **Line endings:** `.gitattributes` forces LF on text files.
- **CI:** GitHub Actions runs build, test and lint on ubuntu, plus a CHANGELOG version check on PRs. Docs-only PRs skip the test jobs.
- **Live smoke:** `.github/workflows/live.yml`, manual only (Actions tab, or the `run-live` PR label). It needs the repository secrets `RCE_TOKEN` and `RCE_DEV_PASSWORD`, and the variables `RCE_DEVICE` (device name or id) and `RCE_SNAPSHOT` (Snapshot name: Network access Permissive, dev mode on).
- **No self-hosted runners:** the owner chose hosted runners only.
- **Costs:** Windows and macOS hosted minutes bill at a multiple of Linux, and RCE Runs bill per minute. Ask the owner before anything that spends money.
