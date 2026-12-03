/** ECP answers are untrusted: read at most this much, and only values made of safe characters. */
const MAX_XML = 64 * 1024;
// `[^>]*` cannot backtrack across tags, so each regex runs in time linear in the (capped) input.
const APP_ID = /<app\b[^>]*?\bid="([A-Za-z0-9_]{1,32})"/;
const PLAYER_STATE = /<player\b[^>]*?\bstate="([a-z]{1,16})"/;

/** The id of the app in `query/active-app` (`dev` for a sideloaded channel); undefined on the Home screen. */
export function activeAppId(xml: string): string | undefined {
  return APP_ID.exec(xml.slice(0, MAX_XML))?.[1];
}

/** The `state` of `query/media-player`: `play`, `pause`, `buffer`, `close`, … */
export function mediaState(xml: string): string | undefined {
  return PLAYER_STATE.exec(xml.slice(0, MAX_XML))?.[1];
}
