// One billed RCE Run for a live script: starts the Cloud Device from its Snapshot, hands the running
// instance to `body`, and always stops the Run it started (also on SIGINT/SIGTERM and failures).
// Reads RCE_TOKEN, RCE_DEV_PASSWORD, RCE_DEVICE and RCE_SNAPSHOT. The Snapshot needs Network access =
// Permissive (ECP answers 403 in Limited mode) and dev mode on.
import { RceClient } from 'roku-rce';

// Read and removed when this module loads, before the importing script starts any child process
// (zip, Resource Monitor). roku-perf starts Resource Monitor with this process's environment; it gets
// the token on purpose (as ROKU_CLOUD_EMULATOR_TOKEN), and nothing else needs either secret.
const { RCE_TOKEN: token, RCE_DEV_PASSWORD: devPassword, RCE_DEVICE: deviceRef, RCE_SNAPSHOT: snapshotName } = process.env;
delete process.env.RCE_TOKEN;
delete process.env.RCE_DEV_PASSWORD;

/**
 * Runs `body({ instance, target, startedAtMs })` on one Run capped at `maxRuntimeS`. `body` returns
 * true when its checks passed. Sets `process.exitCode = 1` on a failed check, an error, or a stop that
 * may have left the Run billing.
 */
export async function runOnRce({ maxRuntimeS }, body) {
  if (!token || !devPassword || !deviceRef || !snapshotName) {
    throw new Error('Set RCE_TOKEN, RCE_DEV_PASSWORD, RCE_DEVICE and RCE_SNAPSHOT.');
  }

  const rce = new RceClient({ token, devPassword });
  const device = await rce.findDevice(deviceRef);
  const snapshot = (await rce.listSnapshots(device.id)).find((s) => s.name === snapshotName);
  if (!snapshot?.ready) throw new Error(`Snapshot ${snapshotName} of ${device.name} is missing or not ready.`);
  const billingWarning = `::error::A Run may still be billing on Cloud Device ${device.id} (${device.name}): stop it in the RCE portal.`;

  /**
   * Stops the Runs this client started, retrying while a stop fails, and returns false if one may
   * still be billing. A Run someone else started on the device is never touched.
   */
  async function stopOwnRuns(timeoutMs, attempts) {
    // Once a stop went out, success needs `shutdown` seen: a later stopStartedRuns may report nothing.
    let stoppedAny = false;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const r = await rce.stopStartedRuns({ timeoutMs });
        console.log('stop', JSON.stringify(r));
        stoppedAny ||= r.stopped.length > 0;
        if (!r.failed.length) {
          if (stoppedAny) await rce.waitUntilShutdown(device.id);
          return true;
        }
      } catch (e) {
        // A failed stop or shutdown wait: the Run may still be billing, so retry, then fail the job.
        console.error('stop', e);
      }
      // A short network blip should not use up every attempt.
      if (attempt < attempts) await new Promise((r) => setTimeout(r, 5000));
    }
    console.error(billingWarning);
    return false;
  }

  // A cancelled CI job gets SIGINT, then SIGTERM about 7.5 s later; the handler fits in that gap. Repeats are ignored so the stop finishes.
  let stopping = false;
  let starting;
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.on(sig, async () => {
      if (stopping) return;
      stopping = true;
      console.error(`${sig}: stopping the Run`);
      // A start still waiting for its answer may not track its Run yet: give it up to 4 s to settle.
      await Promise.race([starting?.catch(() => {}), new Promise((r) => setTimeout(r, 4000))]);
      await stopOwnRuns(3000, 1);
      process.exit(code);
    });
  }

  // A throw nothing awaits (a timer, a stray promise) would end the process without the stop below.
  for (const event of ['uncaughtException', 'unhandledRejection']) {
    process.on(event, async (e) => {
      console.error(event, e);
      process.exitCode = 1; // also when a stop is already under way: the error must fail the job
      if (stopping) return;
      stopping = true;
      // No CI deadline here (unlike a signal): wait for a start in flight, or its Run would bill unseen.
      await starting?.catch(() => {});
      await stopOwnRuns(30_000, 3);
      process.exit(1);
    });
  }

  let failed = false;
  try {
    const startedAtMs = Date.now();
    starting = rce.start(device.id, {
      snapshotId: snapshot.id,
      firmwareVersionId: snapshot.firmware_version_id ?? undefined,
      maxRuntime: maxRuntimeS,
    });
    await starting;
    const ready = await rce.waitUntilReady(device.id);
    const instance = rce.instance(ready);
    const target = { instanceUrl: ready.running_device?.instance_api_url, token };
    if (!(await body({ instance, target, startedAtMs }))) failed = true;
  } catch (e) {
    console.error(e);
    failed = true;
  } finally {
    // After a signal its handler does the stop and exits. Once this stop begins, signals are ignored.
    if (!stopping) {
      stopping = true;
      if (!(await stopOwnRuns(30_000, 3))) failed = true;
    }
    console.log('done');
  }
  if (failed) process.exitCode = 1;
}
