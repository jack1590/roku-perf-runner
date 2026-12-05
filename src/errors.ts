export type RunnerErrorCode = 'bad_flow' | 'bad_input' | 'flow_failed' | 'scene_timeout' | 'profile_too_short' | 'out_of_time' | 'channel_exited' | 'ecp_forbidden';

/** Every error this library throws on its own. Device and RCE errors pass through as they are. */
export class RunnerError extends Error {
  readonly code: RunnerErrorCode;
  constructor(code: RunnerErrorCode, message: string) {
    super(message);
    this.name = 'RunnerError';
    this.code = code;
  }
}

/**
 * An error's message on one line: newlines and other control characters escaped, so text from a
 * device or the RCE API can't start a CI workflow command (`::error::`) in a log.
 */
export function errorText(e: unknown): string {
  return escapeText(e instanceof Error ? e.message : String(e));
}

/** `s` as JSON string content, with every control and format character (C1, bidi, zero-width, tags) escaped as `\uXXXX`. */
export function escapeText(s: string): string {
  return JSON.stringify(s)
    .slice(1, -1)
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join(''));
}
