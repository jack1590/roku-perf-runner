/** ECP answers are untrusted: read at most this much, and only values made of safe characters. */
const MAX_XML = 64 * 1024;
const APP_ID = /^[A-Za-z0-9_]{1,32}$/;
const STATE = /^[a-z]{1,16}$/;
const COUNT = /^\d{1,6}$/;

/**
 * The value of `name` in the first complete `<tag ...>` that has it, if it is `safe`. One pass:
 * each tag is read once, and a tag that never closes ends the search.
 */
function attr(xml: string, tag: string, name: string, safe: RegExp): string | undefined {
  if (typeof xml !== 'string') return undefined;
  const s = xml.slice(0, MAX_XML);
  const open = `<${tag}`;
  const value = new RegExp(`\\s${name}="([^"]*)"`);
  for (let i = s.indexOf(open); i !== -1; ) {
    const end = s.indexOf('>', i);
    if (end === -1) return undefined;
    // `<app-x` or `<application` are other tags.
    if (/\s/.test(s[i + open.length] ?? '')) {
      const v = value.exec(s.slice(i, end))?.[1];
      if (v !== undefined) return safe.test(v) ? v : undefined;
    }
    i = s.indexOf(open, end);
  }
  return undefined;
}

/** The id of the app in `query/active-app` (`dev` for a sideloaded channel); undefined on the Home screen. */
export function activeAppId(xml: string): string | undefined {
  return attr(xml, 'app', 'id', APP_ID);
}

/** The `state` of `query/media-player`: `play`, `pause`, `buffer`, `close`, … */
export function mediaState(xml: string): string | undefined {
  return attr(xml, 'player', 'state', STATE);
}

/** The `node-count` of `query/sgnodes/roots`: above 0 once the channel's scene exists. */
export function sceneRootCount(xml: string): number | undefined {
  const v = attr(xml, 'Root_Nodes', 'node-count', COUNT);
  return v === undefined ? undefined : Number(v);
}

// ponytail: any video longer than this counts as content, so a long ad or an autoplay preview does too
// (a flow can raise it with `minDurationMs`). ECP can't tie a stream to its link; to be sure, also read a
// marker the channel prints on the debug console (port 8085) when the linked title starts.
const MIN_CONTENT_MS = 10_000;

const ms = (s: string, tag: 'position' | 'duration') => {
  const v = new RegExp(`<${tag}>(\\d{1,12}) ms</${tag}>`).exec(s)?.[1];
  return v === undefined ? undefined : Number(v);
};
const isLive = (s: string) => /<is_live(?: blocked="[a-z]{1,8}")?>true<\/is_live>/.test(s);

/**
 * The position in ms from `query/media-player` while content plays: state `play`, and live or longer
 * than `minDurationMs` (default 10 s). Undefined otherwise: a channel can report `play` for its splash
 * video long after it ended.
 */
export function contentPosition(xml: string, minDurationMs = MIN_CONTENT_MS): number | undefined {
  if (mediaState(xml) !== 'play') return undefined;
  const s = xml.slice(0, MAX_XML);
  return isLive(s) || (ms(s, 'duration') ?? 0) > minDurationMs ? ms(s, 'position') : undefined;
}

/**
 * Whether `query/media-player` says nothing is playing or loading: an ended state, or a splash video
 * still on `play` (any video up to `minDurationMs`, as in `contentPosition`). False for an answer it can't read.
 */
export function playerSettled(xml: string, minDurationMs = MIN_CONTENT_MS): boolean {
  const state = mediaState(xml);
  if (state === undefined) return false;
  if (['close', 'stop', 'none', 'finished', 'error'].includes(state)) return true;
  if (state !== 'play' && state !== 'pause') return false;
  const s = xml.slice(0, MAX_XML);
  return !isLive(s) && (ms(s, 'duration') ?? Infinity) <= minDurationMs;
}
