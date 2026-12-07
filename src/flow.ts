import { setTimeout as delay } from 'node:timers/promises';
import { activeAppId, contentPosition, mediaState, playerSettled } from './ecp.js';
import { RunnerError } from './errors.js';
import type { Metrics } from './metrics.js';

/** What a flow needs from a device. `RceInstance` from roku-rce fits as it is. */
export interface Device {
  keypress(key: string): Promise<void>;
  ecp(path: string, method?: 'GET' | 'POST'): Promise<string>;
}

export type Probe = { activeApp: string } | { mediaState: string };

/** A deep link, as the channel takes it. */
export interface DeepLink {
  contentId: string;
  mediaType: string;
}

export type Step =
  | { launch: string }
  | { press: string; times?: number; gapMs?: number }
  | { wait: number }
  | { until: Probe; timeoutMs?: number; everyMs?: number }
  /** Sends the link to the running channel and goes on: to a page, or away from one that keeps playing. */
  | { open: DeepLink }
  /**
   * Waits for earlier playback to stop, sends the link to the running channel, and waits until content
   * plays: live, or longer than `minDurationMs`. `metric` names its start time.
   */
  | { play: DeepLink; metric?: string; minDurationMs?: number; timeoutMs?: number; everyMs?: number };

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
  /** Start times of the `play` steps that name a `metric`, in ms. */
  metrics: Metrics;
}

export interface FlowOptions {
  now?: () => number;
  /** The signal is there so a stopped pause can clear its timer. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Longest wait for one key press, launch or deep link to answer. Default 30000. A call that times out is not
   * cancelled (`Device` has no way to), so it may still reach the device; the flow stops at that step.
   */
  callTimeoutMs?: number;
  /** Stops a step that polls (`until`, `play`): it fails with `stopped while waiting for …`. Other steps finish. */
  signal?: AbortSignal;
}

const DEFAULT_GAP_MS = 250;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_EVERY_MS = 500;
const DEFAULT_PLAY_TIMEOUT_MS = 60_000;
const DEFAULT_PLAY_EVERY_MS = 250;
// Earlier playback gets this long to stop before a `play` step sends its link.
const SETTLE_MS = 10_000;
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
// Link values are percent-encoded into a query string: printable ASCII is enough.
const CONTENT_ID = /^[\x20-\x7e]{1,512}$/;
const MEDIA_TYPE = /^[A-Za-z]{1,32}$/;
// Never the name of a captured metric.
const START_METRIC = /^(?!bsprof_|rrm_)[a-z][a-z0-9_]{0,55}_ms$/;

const ALLOWED: Record<string, string[]> = {
  launch: ['launch'],
  press: ['press', 'times', 'gapMs'],
  wait: ['wait'],
  until: ['until', 'timeoutMs', 'everyMs'],
  open: ['open'],
  play: ['play', 'metric', 'minDurationMs', 'timeoutMs', 'everyMs'],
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
  }
  if (action === 'play' || action === 'open') {
    const p = s[action];
    if (!isObject(p) || Object.keys(p).some((k) => k !== 'contentId' && k !== 'mediaType')) fail(i, `${action} needs contentId and mediaType only`);
    if (!(typeof p.contentId === 'string' && CONTENT_ID.test(p.contentId))) fail(i, 'contentId must be 1..512 printable ASCII characters');
    if (!(typeof p.mediaType === 'string' && MEDIA_TYPE.test(p.mediaType))) fail(i, 'bad mediaType');
  }
  if (action === 'play') {
    if (s.metric !== undefined && !(typeof s.metric === 'string' && START_METRIC.test(s.metric))) fail(i, 'metric must be a lowercase name that ends in _ms and does not start with bsprof_ or rrm_');
    if (s.minDurationMs !== undefined && !isMs(s.minDurationMs)) fail(i, `minDurationMs must be 0..${MAX_MS}`);
  }
  if (action === 'until' || action === 'play') {
    if (s.timeoutMs !== undefined && !isMs(s.timeoutMs, 1)) fail(i, `timeoutMs must be 1..${MAX_MS}`);
    if (s.everyMs !== undefined && !isMs(s.everyMs, MIN_EVERY_MS)) fail(i, `everyMs must be ${MIN_EVERY_MS}..${MAX_MS}`);
  }
}

/** The start-time metrics a flow gives. */
export const startMetrics = (flow: Flow): string[] => flow.steps.flatMap((s) => ('play' in s && s.metric !== undefined ? [s.metric] : []));

/** Checks a flow read from JSON. Throws `bad_flow` on the first problem; nothing is sent to a device. */
export function validateFlow(x: unknown): Flow {
  if (!isObject(x)) throw new RunnerError('bad_flow', 'flow is not an object');
  if (!(typeof x.name === 'string' && x.name.length > 0 && x.name.length <= 64)) throw new RunnerError('bad_flow', 'flow needs a name');
  if (!Array.isArray(x.steps) || x.steps.length === 0 || x.steps.length > MAX_STEPS) throw new RunnerError('bad_flow', `steps must be an array of 1..${MAX_STEPS} steps`);
  x.steps.forEach(checkStep);
  const metrics = startMetrics(x as unknown as Flow);
  if (new Set(metrics).size !== metrics.length) throw new RunnerError('bad_flow', 'two play steps have the same metric');
  return x as unknown as Flow;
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

interface Clock {
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

interface Poll {
  /** For the error: what it waits for. */
  what: string;
  path: string;
  /** Reads an answer: whether the wait is over, and what it saw. */
  read: (xml: string) => { done: boolean; saw: string };
  timeoutMs: number;
  /** On the flow's clock. Default: `timeoutMs` from now. */
  deadline?: number;
  everyMs: number;
}

/** Polls one ECP query until `read` is done. A failed query is retried: the device may still be starting. */
async function pollUntil(device: Device, p: Poll, { now, sleep }: Clock, signal?: AbortSignal): Promise<void> {
  const deadline = p.deadline ?? now() + p.timeoutMs;
  let last = 'none';
  const ended = (why: string) => new Error(`${why} waiting for ${p.what} (last: ${last})`);
  const STOPPED = new Error('stopped');
  let onAbort = () => {};
  const stop = new Promise<never>((_, reject) => { onAbort = () => reject(STOPPED); });
  stop.catch(() => {});
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) throw STOPPED;
      try {
        const { done, saw } = p.read(await within(Promise.race([device.ecp(p.path), stop]), Math.max(deadline - now(), MIN_PROBE_MS)));
        last = saw;
        if (done) return;
      } catch (e) {
        if (e === LATE || e === STOPPED) throw e;
        last = `error ${(e as Error).message}`;
      }
      const left = deadline - now();
      if (left <= 0) throw LATE;
      await Promise.race([stop, sleep(Math.min(p.everyMs, left), signal)]);
    }
  } catch (e) {
    throw e === LATE ? ended(`timeout after ${p.timeoutMs} ms`) : e === STOPPED ? ended('stopped while') : e;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Runs one step. A `play` step gives its start time. */
async function runStep(device: Device, step: Step, clock: Clock, callMs: number, signal?: AbortSignal): Promise<number | void> {
  const { now, sleep } = clock;
  // A device call that never answers would stall the flow while the Run keeps billing.
  const call = async (p: Promise<unknown>) => {
    try {
      await within(p, callMs);
    } catch (e) {
      throw e === LATE ? new Error(`no answer from the device in ${callMs} ms`) : e;
    }
  };
  const send = (link: DeepLink) => call(device.ecp(`input?contentId=${encodeURIComponent(link.contentId)}&mediaType=${link.mediaType}`, 'POST'));
  if ('open' in step) return send(step.open);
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
  if ('play' in step) {
    const timeoutMs = step.timeoutMs ?? DEFAULT_PLAY_TIMEOUT_MS;
    const everyMs = step.everyMs ?? DEFAULT_PLAY_EVERY_MS;
    const deadline = now() + timeoutMs;
    const path = 'query/media-player';
    const state = (xml: string) => mediaState(xml) ?? 'none';
    // Earlier content, also one that rebuffers now, would count as the new one if the channel ignored the link.
    await pollUntil(device, {
      what: 'earlier playback to stop', path, everyMs, timeoutMs: Math.min(SETTLE_MS, timeoutMs),
      read: (xml) => ({ done: playerSettled(xml, step.minDurationMs), saw: state(xml) }),
    }, clock, signal);
    const sent = now();
    await send(step.play);
    let before: number | undefined;
    await pollUntil(device, {
      what: 'content to play', path, everyMs, timeoutMs, deadline,
      read: (xml) => {
        const position = contentPosition(xml, step.minDurationMs);
        const done = position !== undefined && before !== undefined && position > before;
        before = position;
        return { done, saw: `${state(xml)}${position === undefined ? ', no content' : ` at ${position} ms`}` };
      },
    }, clock, signal);
    return now() - sent;
  }
  const [kind, want] = Object.entries(step.until)[0] as [string, string];
  const [path, read] = kind === 'activeApp' ? ['query/active-app', activeAppId] as const : ['query/media-player', mediaState] as const;
  await pollUntil(device, {
    what: `${kind} ${want}`, path, everyMs: step.everyMs ?? DEFAULT_EVERY_MS, timeoutMs: step.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    read: (xml) => {
      const got = read(xml);
      return { done: got === want, saw: got ?? 'none' };
    },
  }, clock, signal);
}

/** Runs the steps in order and stops at the first failing one. Device errors become the step's `error`. */
export async function runFlow(device: Device, flow: Flow, opts: FlowOptions = {}): Promise<FlowResult> {
  validateFlow(flow);
  const callMs = opts.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  if (!isMs(callMs, 1)) throw new RunnerError('bad_input', `callTimeoutMs must be 1..${MAX_MS}`);
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number, signal?: AbortSignal) => delay(ms, undefined, { signal }));
  const started = now();
  const steps: StepResult[] = [];
  const metrics: Metrics = {};
  for (const step of flow.steps) {
    const t = now();
    try {
      const startMs = await runStep(device, step, { now, sleep }, callMs, opts.signal);
      if ('play' in step && step.metric !== undefined && startMs !== undefined) metrics[step.metric] = startMs;
      steps.push({ step, ms: now() - t });
    } catch (e) {
      steps.push({ step, ms: now() - t, error: (e as Error).message });
      return { name: flow.name, ok: false, ms: now() - started, steps, metrics };
    }
  }
  return { name: flow.name, ok: true, ms: now() - started, steps, metrics };
}
