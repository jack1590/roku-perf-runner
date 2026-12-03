import { activeAppId, mediaState } from './ecp.js';
import { RunnerError } from './errors.js';

/** What a flow needs from a device. `RceInstance` from roku-rce fits as it is. */
export interface Device {
  keypress(key: string): Promise<void>;
  ecp(path: string, method?: 'GET' | 'POST'): Promise<string>;
}

export type Probe = { activeApp: string } | { mediaState: string };

export type Step =
  | { launch: string }
  | { press: string; times?: number; gapMs?: number }
  | { wait: number }
  | { until: Probe; timeoutMs?: number; everyMs?: number };

export interface Flow {
  name: string;
  steps: Step[];
}

export interface StepResult {
  step: Step;
  ms: number;
  error?: string;
}

export interface FlowResult {
  name: string;
  ok: boolean;
  ms: number;
  steps: StepResult[];
}

export interface FlowOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Longest wait for one key press or launch to answer. Default 30000. A call that times out is not
   * cancelled (`Device` has no way to), so it may still reach the device; the flow stops at that step.
   */
  callTimeoutMs?: number;
}

const DEFAULT_GAP_MS = 250;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_EVERY_MS = 500;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
// A probe started just before the deadline still gets this long to answer, so `until` may overrun by up to 1 s.
const MIN_PROBE_MS = 1_000;
const MAX_TIMES = 50;
// With MAX_MS per delay this bounds a flow's length; the Run's maxRuntime bounds its cost.
const MAX_STEPS = 200;
// Node turns a delay above 2^31-1 ms into 1 ms, and a tiny poll gap floods a billed device.
const MAX_MS = 600_000;
const MIN_EVERY_MS = 100;

// Keys and ids end up in ECP URL paths, so only plain names pass: no `/`, `.` or `%`.
const KEY = /^(?:Lit_[A-Za-z0-9]|[A-Za-z][A-Za-z0-9]{0,31})$/;
const APP_ID = /^[A-Za-z0-9_]{1,32}$/;
const STATE = /^[a-z]{1,16}$/;

const ALLOWED: Record<string, string[]> = {
  launch: ['launch'],
  press: ['press', 'times', 'gapMs'],
  wait: ['wait'],
  until: ['until', 'timeoutMs', 'everyMs'],
};

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isMs = (x: unknown, min = 0): x is number => typeof x === 'number' && x >= min && x <= MAX_MS;
const own = (o: object, k: string) => Object.hasOwn(o, k);

function fail(i: number, why: string): never {
  throw new RunnerError('bad_flow', `step ${i}: ${why}`);
}

function checkStep(s: unknown, i: number): void {
  if (!isObject(s)) fail(i, 'not an object');
  const actions = Object.keys(s).filter((k) => own(ALLOWED, k));
  if (actions.length !== 1) fail(i, `needs exactly one of ${Object.keys(ALLOWED).join(', ')}`);
  const action = actions[0];
  const extra = Object.keys(s).filter((k) => !ALLOWED[action].includes(k));
  if (extra.length) fail(i, `unknown keys for ${action}: ${extra.join(', ')}`);

  if (action === 'launch' && !(typeof s.launch === 'string' && APP_ID.test(s.launch))) fail(i, 'bad channel id');
  if (action === 'press') {
    if (!(typeof s.press === 'string' && KEY.test(s.press))) fail(i, 'bad key');
    if (s.times !== undefined && !(Number.isInteger(s.times) && (s.times as number) >= 1 && (s.times as number) <= MAX_TIMES)) {
      fail(i, `times must be 1..${MAX_TIMES}`);
    }
    if (s.gapMs !== undefined && !isMs(s.gapMs)) fail(i, `gapMs must be 0..${MAX_MS}`);
  }
  if (action === 'wait' && !isMs(s.wait)) fail(i, `wait must be 0..${MAX_MS}`);
  if (action === 'until') {
    const p = s.until;
    if (!isObject(p) || Object.keys(p).length !== 1) fail(i, 'until needs one probe');
    if (own(p, 'activeApp')) {
      if (!(typeof p.activeApp === 'string' && APP_ID.test(p.activeApp))) fail(i, 'bad activeApp');
    } else if (own(p, 'mediaState')) {
      if (!(typeof p.mediaState === 'string' && STATE.test(p.mediaState))) fail(i, 'bad mediaState');
    } else fail(i, 'unknown probe');
    if (s.timeoutMs !== undefined && !isMs(s.timeoutMs, 1)) fail(i, `timeoutMs must be 1..${MAX_MS}`);
    if (s.everyMs !== undefined && !isMs(s.everyMs, MIN_EVERY_MS)) fail(i, `everyMs must be ${MIN_EVERY_MS}..${MAX_MS}`);
  }
}

/** Checks a flow read from JSON. Throws `bad_flow` on the first problem; nothing is sent to a device. */
export function validateFlow(x: unknown): Flow {
  if (!isObject(x)) throw new RunnerError('bad_flow', 'flow is not an object');
  if (!(typeof x.name === 'string' && x.name.length > 0 && x.name.length <= 64)) throw new RunnerError('bad_flow', 'flow needs a name');
  if (!Array.isArray(x.steps) || x.steps.length === 0 || x.steps.length > MAX_STEPS) throw new RunnerError('bad_flow', `steps must be an array of 1..${MAX_STEPS} steps`);
  x.steps.forEach(checkStep);
  return x as unknown as Flow;
}

async function probe(device: Device, p: Probe): Promise<string | undefined> {
  if ('activeApp' in p) return activeAppId(await device.ecp('query/active-app'));
  return mediaState(await device.ecp('query/media-player'));
}

const LATE = new Error('late');

/** Settles like `p`, or rejects with `LATE` once `ms` of real time pass. A device call may never answer. */
async function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(LATE), ms); });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function runStep(device: Device, step: Step, now: () => number, sleep: (ms: number) => Promise<void>, callMs: number): Promise<void> {
  // A device call that never answers would stall the flow while the Run keeps billing.
  const call = async (p: Promise<unknown>) => {
    try {
      await within(p, callMs);
    } catch (e) {
      throw e === LATE ? new Error(`no answer from the device in ${callMs} ms`) : e;
    }
  };
  if ('launch' in step) return call(device.ecp(`launch/${step.launch}`, 'POST'));
  if ('wait' in step) return sleep(step.wait);
  if ('press' in step) {
    const times = step.times ?? 1;
    for (let n = 0; n < times; n++) {
      if (n > 0) await sleep(step.gapMs ?? DEFAULT_GAP_MS);
      await call(device.keypress(step.press));
    }
    return;
  }
  const [kind, want] = Object.entries(step.until)[0] as [string, string];
  const timeout = step.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = now() + timeout;
  let last = 'none';
  const timedOut = () => new Error(`timeout after ${timeout} ms waiting for ${kind} ${want} (last: ${last})`);
  for (;;) {
    try {
      const got = await within(probe(device, step.until), Math.max(deadline - now(), MIN_PROBE_MS));
      if (got === want) return;
      last = got ?? 'none';
    } catch (e) {
      if (e === LATE) throw timedOut();
      // The device may still be starting: a failed probe is retried like a wrong answer.
      last = `error ${(e as Error).message}`;
    }
    const left = deadline - now();
    if (left <= 0) throw timedOut();
    await sleep(Math.min(step.everyMs ?? DEFAULT_EVERY_MS, left));
  }
}

/** Runs the steps in order and stops at the first failing one. Device errors become the step's `error`. */
export async function runFlow(device: Device, flow: Flow, opts: FlowOptions = {}): Promise<FlowResult> {
  validateFlow(flow);
  const callMs = opts.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  if (!isMs(callMs, 1)) throw new RunnerError('bad_input', `callTimeoutMs must be 1..${MAX_MS}`);
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = now();
  const steps: StepResult[] = [];
  for (const step of flow.steps) {
    const t = now();
    try {
      await runStep(device, step, now, sleep, callMs);
      steps.push({ step, ms: now() - t });
    } catch (e) {
      steps.push({ step, ms: now() - t, error: (e as Error).message });
      return { name: flow.name, ok: false, ms: now() - started, steps };
    }
  }
  return { name: flow.name, ok: true, ms: now() - started, steps };
}
