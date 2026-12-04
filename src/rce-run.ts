import { RceClient, type RceInstance } from 'roku-rce';
import { errorText, escapeText } from './errors.js';

/** The part of a roku-rce `RceClient` a Run needs. */
export type RceRunClient = Pick<RceClient, 'findDevice' | 'listSnapshots' | 'start' | 'waitUntilReady' | 'instance' | 'stopStartedRuns' | 'waitUntilShutdown'>;

/** The part of `process` a Run needs: its signals and error events, and a way to exit. */
export interface RunProcess {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
  exit(code: number): void;
  exitCode?: number | string | null;
}

export interface RunOnRceOptions {
  token: string;
  devPassword: string;
  /** Cloud Device name or id. */
  device: string | number;
  /** Snapshot name. It needs Network access Permissive (ECP answers 403 in Limited mode) and dev mode on. */
  snapshot: string;
  /** The Run's cap in seconds. */
  maxRuntimeS: number;
  log?: (line: string) => void;
  /** For tests. */
  client?: RceRunClient;
  proc?: RunProcess;
  /** Pause between stop attempts. Default 5000. */
  stopRetryMs?: number;
  /** How long a signal waits for a start in flight. Default 2000: with the stop (2.5 s) and its shutdown wait (2.5 s), it fits CI's ~7.5 s SIGINT-to-SIGTERM gap. */
  startGraceMs?: number;
  /** The exit code after a stray (uncaught or unhandled) error. Default 1; the CLI uses 2 ("could not compare"). */
  errorExitCode?: number;
}

export interface RunContext {
  instance: RceInstance;
  /** The same device for roku-perf's captures. */
  target: { instanceUrl: string; token: string };
  startedAtMs: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Starts one billed Cloud Device Run from a Snapshot, runs `body` on it, and always stops the Run it
 * started: after `body`, on SIGINT/SIGTERM (then exits 130/143), and on an uncaught exception or an
 * unhandled rejection (then exits `errorExitCode`, default 1). A failed stop is retried 3 times.
 * Returns whether `body` passed and whether the stop is confirmed; `stopped: false` means the Run may
 * still be billing.
 */
export async function runOnRce(o: RunOnRceOptions, body: (ctx: RunContext) => Promise<boolean>): Promise<{ passed: boolean; stopped: boolean }> {
  if (!o.token || !o.devPassword || (o.device !== 0 && !o.device) || !o.snapshot) {
    throw new Error('runOnRce needs token, devPassword, device and snapshot (RCE_TOKEN, RCE_DEV_PASSWORD, RCE_DEVICE, RCE_SNAPSHOT).');
  }
  if (!(Number.isInteger(o.maxRuntimeS) && o.maxRuntimeS > 0)) throw new Error('maxRuntimeS must be a whole number of seconds above 0');
  const log = o.log ?? ((line: string) => console.error(line));
  const proc = o.proc ?? (process as unknown as RunProcess);
  const retryMs = o.stopRetryMs ?? 5000;
  const rce: RceRunClient = o.client ?? new RceClient({ token: o.token, devPassword: o.devPassword });
  const device = await rce.findDevice(o.device);
  const snapshot = (await rce.listSnapshots(device.id)).find((s) => s.name === o.snapshot);
  if (!snapshot?.ready) throw new Error(`Snapshot ${o.snapshot} of "${escapeText(String(device.name))}" is missing or not ready.`);

  /** Stops the Runs this client started, retrying; false if one may still be billing. A Run someone else started is never touched. */
  const stopOwnRuns = async (timeoutMs: number, attempts: number, shutdownMs?: number) => {
    // Once a stop went out, success needs `shutdown` seen: a later stopStartedRuns may report nothing.
    let stoppedAny = false;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const r = await rce.stopStartedRuns({ timeoutMs });
        log(`stop ${JSON.stringify(r)}`);
        stoppedAny ||= r.stopped.length > 0;
        if (!r.failed.length) {
          if (stoppedAny) await rce.waitUntilShutdown(device.id, shutdownMs === undefined ? undefined : { timeoutMs: shutdownMs });
          return true;
        }
      } catch (e) {
        log(`stop failed: ${errorText(e)}`);
      }
      if (attempt < attempts) await sleep(retryMs);
    }
    log(`::error::A Run may still be billing on Cloud Device ${device.id} ("${escapeText(String(device.name))}"): stop it in the RCE portal.`);
    return false;
  };

  let stopping = false;
  let starting: Promise<unknown> | undefined;
  // The stop a signal or error handler began, so the main path can wait for its real outcome.
  let handlerStop: Promise<boolean> | undefined;
  // A stray error (uncaught or unhandled) fails the result even if the body passed.
  let errored = false;
  // A signal that lands while a stop is already under way: that stop finishes, then we exit with it.
  let signalled: number | undefined;
  const listeners: [string, (...args: unknown[]) => void][] = [];
  // A cancelled CI job gets SIGINT, then SIGTERM about 7.5 s later; the handler fits in that gap.
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    listeners.push([sig, async () => {
      if (stopping) {
        signalled ??= code;
        log(`${sig} during the stop: exiting ${code} once it ends`);
        return;
      }
      stopping = true;
      log(`${sig}: stopping the Run`);
      handlerStop = (async () => {
        // A start still waiting for its answer may not track its Run yet: give it `startGraceMs` (default 2 s) to settle.
        let settled = !starting;
        let grace: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          starting?.catch(() => {}).then(() => (settled = true)),
          new Promise((r) => (grace = setTimeout(r, o.startGraceMs ?? 2000))),
        ]);
        clearTimeout(grace);
        // 2 s grace + 2.5 s stop + 2.5 s shutdown wait = 7 s, inside CI's ~7.5 s gap before SIGTERM.
        const ok = await stopOwnRuns(2500, 1, 2500);
        if (settled) return ok;
        // The start is still out: its Run may appear after this stop and bill until maxRuntime.
        log(`::error::A start on Cloud Device ${device.id} ("${escapeText(String(device.name))}") had not answered: its Run may still be billing. Check the RCE portal.`);
        return false;
      })();
      await handlerStop;
      proc.exit(code);
    }]);
  }
  // A throw nothing awaits (a timer, a stray promise) would end the process without the stop below.
  for (const event of ['uncaughtException', 'unhandledRejection']) {
    listeners.push([event, async (e: unknown) => {
      log(`${event}: ${errorText(e)}`);
      errored = true;
      if (stopping) {
        // A stop is already under way: let it finish, but the job must still fail.
        proc.exitCode = o.errorExitCode ?? 1;
        return;
      }
      stopping = true;
      handlerStop = (async () => {
        // No CI deadline here (unlike a signal): wait for a start in flight, or its Run would bill unseen.
        await starting?.catch(() => {});
        return stopOwnRuns(30_000, 3);
      })();
      await handlerStop;
      // A cancel that came during this stop wins: the job reports it as cancelled.
      proc.exit(signalled ?? o.errorExitCode ?? 1);
    }]);
  }
  for (const [event, fn] of listeners) proc.on(event, fn);

  let passed = false;
  let stopped = false;
  try {
    const startedAtMs = Date.now();
    starting = rce.start(device.id, {
      snapshotId: snapshot.id,
      firmwareVersionId: snapshot.firmware_version_id ?? undefined,
      maxRuntime: o.maxRuntimeS,
    });
    await starting;
    // A signal or error handler that began stopping during the start owns the Run now.
    const unlessStopping = () => {
      if (stopping) throw new Error('the Run is being stopped (a signal or error came during the start)');
    };
    unlessStopping();
    const ready = await rce.waitUntilReady(device.id);
    unlessStopping();
    const instance = rce.instance(ready);
    const instanceUrl = ready.running_device?.instance_api_url;
    // Checked before `body` spends billed time on installs that the captures could never reach.
    if (typeof instanceUrl !== 'string' || !instanceUrl) throw new Error('the ready Cloud Device has no instance_api_url');
    const target = { instanceUrl, token: o.token };
    passed = await body({ instance, target, startedAtMs });
  } catch (e) {
    log(`error: ${errorText(e)}`);
  } finally {
    // After a signal or error event its handler does the stop and exits. Once this stop begins, they defer to it.
    if (!stopping) {
      stopping = true;
      stopped = await stopOwnRuns(30_000, 3);
    } else {
      stopped = (await handlerStop) ?? false;
    }
    for (const [event, fn] of listeners) proc.off(event, fn);
  }
  // The job was cancelled during the stop: report it as cancelled, as the signal handler would have.
  if (signalled !== undefined) proc.exit(signalled);
  return { passed: passed && !errored, stopped };
}
